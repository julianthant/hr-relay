import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalParts, proposalStep, startEffect } from "../../src/backend/assistant/typed-proposals.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { COPY_HISTORY_SEED_BUILD, type CopyHistorySeed } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { AssistantProposalOperationSchema, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantM1Settlement, type AssistantProposalSnapshot } from "../../src/models/dashboard/assistant.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { WorkbookLibraryOriginSchema } from "../../src/models/dashboard/workbook-library.js";
import { SavedWorkbookSchema } from "../../src/models/dashboard/workbooks.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { bookContent, bookState, demoId, lookupBook, rosterBook, sampleBooks, sampleRowId, sampleSheetId } from "./everyday-books.js";
import { demoRunInput } from "./everyday-inputs.js";
import { demoPlan, namedPerson, previewSeedPlan } from "./everyday-runs.js";
import { pacificDayStart, planCopySeed } from "../profiles/seed-copy.js";

type Authority = AuthorityDatabase["authority"];
type Seed = Readonly<{ now: Date; profileId: string }>;

function lookupResults({ now, profileId }: Seed) {
  const row = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId,
    buildId: COPY_HISTORY_SEED_BUILD }).runs.find(({ workflow, state }) => workflow.id === "person-lookup" && state === "succeeded");
  if (row === undefined) throw new Error("docs-demo-lookup-run-missing");
  const { workflow, run: { envelope: { runId, enqueuedAt }, displayName, updatedAt } } = row;
  const people = [namedPerson(displayName)];
  const origin = WorkbookLibraryOriginSchema.parse({ kind: "workflow", runId, partitionDay: searchPartitionDay(new Date(enqueuedAt)), workflowId: workflow.id,
    workflowLabel: workflow.label, rowCount: people.length, rowSubject: "person" });
  return { book: { ...lookupBook, people }, origin, savedAt: updatedAt };
}

function seedWorkbooks(repository: Authority["workbooks"], seed: Seed): string {
  const at = seed.now.toISOString(), current = new Map<string, string>();
  const saved = sampleBooks.map(book => book === lookupBook ? lookupResults(seed)
    : { book, origin: { kind: "local" as const }, savedAt: new Date(seed.now.getTime() - book.ageHours * 3_600_000).toISOString() });
  for (const { book, origin, savedAt } of saved) {
    const { name, tags, pinned } = book, { values, libraryId } = bookContent(book, origin);
    current.set(name, libraryId);
    if (repository.read(libraryId) === undefined) {
      const workbook = { name, libraryId, themes: [], hasFormulas: false,
        sheets: [{ id: sampleSheetId, name: "Roster", hidden: [], width: values[0]?.length, headerRow: 1,
          rows: values.map((cells, index) => ({ id: sampleRowId(index), cells: cells.map(value => ({ value })) })) }] };
      repository.create(SavedWorkbookSchema.parse({ libraryId, version: 1, createdAt: savedAt, savedAt, workbook }), origin);
    }
    const changes = [...(pinned ? [{ kind: "pin" as const }] : []), ...(tags.length === 0 ? [] : [{ kind: "set-tags" as const, tags: [...tags] }])];
    changes.forEach((change, index) => repository.libraryAction(libraryId,
      { operationId: demoId(libraryId, change.kind), expectedRevision: index + 1, expectedVersion: 1, change }, at));
  }
  const kept = new Set(current.values());
  for (const { libraryId, version, state } of repository.catalog()) {
    if (!kept.has(libraryId)) repository.libraryAction(libraryId,
      { operationId: demoId(libraryId, "remove"), expectedRevision: state.revision, expectedVersion: version, change: { kind: "remove" } }, at);
  }
  const roster = current.get(rosterBook.name);
  if (roster === undefined) throw new Error("docs-demo-roster-missing");
  return roster;
}

const plain = (text: string) => ({ kind: "plain" as const, text });
const measured = (inputTokens: number, outputTokens: number) =>
  ({ state: "measured" as const, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, callCount: 2 });
const question = "Who on the Work Study roster is still pending review?";
const proposedDocument = "4510";

type Turn = Readonly<{ key: string; text: string; asked: string; answered: string; usage: ReturnType<typeof measured> }>;
type Reply = Pick<NonNullable<AssistantM1Settlement["reply"]>, "kind" | "parts" | "actionId" | "modelText">;

function openChat(history: Authority["assistantHistory"], { conversationId, title, at }: Readonly<{ conversationId: string; title: string; at: string }>) {
  const created = history.apply({ operation: "create", conversationId, title }, at);
  if (created.state !== "saved") throw new Error("docs-demo-chat-not-saved");
  let revision = created.revision;
  return ({ key, text, asked, answered, usage }: Turn, reply: (accepted: { revision: number; messageId: string }) => Reply) => {
    const messageId = deriveStableUuid(conversationId, `${key}-ask`);
    const accepted = history.accept({ conversationId, expectedRevision: revision, messageId, text, modelText: text, subjectRef: null,
      attachments: [], proposalAnswer: null, now: asked });
    if (accepted.state !== "accepted") throw new Error("docs-demo-chat-not-saved");
    const settled = history.settle(accepted, { delivery: "answered", usage,
      reply: { id: deriveStableUuid(conversationId, `${key}-reply`), ...reply({ revision: accepted.revision, messageId }) } }, answered);
    if (settled === undefined) throw new Error("docs-demo-chat-not-saved");
    revision = settled;
  };
}

function pendingReply(roster: string): Reply {
  const pending = rosterBook.people.filter((_, index) => bookState(rosterBook, index) === "Pending review");
  const count = `${String(pending.length)} people on `;
  return { kind: "answer", modelText: `${count}Sample Work Study Roster are pending review: ${pending.map(([name, eid]) => `${name} (${eid})`).join(", ")}.`, parts: [
    { kind: "text", runs: [plain(count),
      { kind: "link", label: "Sample Work Study Roster", target: { kind: "workbook", libraryId: roster } }, plain(" are pending review:")] },
    { kind: "bullets", items: pending.map(([name, eid]) => [{ kind: "value", value: name }, plain(" · EID "), { kind: "value", value: eid }]) }] };
}

function seedChat({ assistantHistory: history, assistantProposals: proposals }: Authority, { now, profileId }: Seed, roster: string): void {
  const at = now.toISOString(), conversationId = demoId("assistant-proposal", roster), id = (part: string) => deriveStableUuid(conversationId, part);
  history.reclaimExpired(at);
  const complete = proposals.read(id("proposal")) !== undefined;
  for (const chat of history.list(at).chats) {
    if (chat.id === conversationId && complete) continue;
    history.apply({ operation: "clear", conversationId: chat.id, expectedRevision: chat.revision }, at);
  }
  if (complete) return;
  const descriptor = WORKFLOW_MODULES.find(module => module.descriptor.id === "separations")?.descriptor;
  if (descriptor === undefined) throw new Error("docs-demo-workflow-missing");
  const spanMs = Math.min(360_000, now.getTime() - pacificDayStart(now));
  const [asked, answered, requested, proposed] = [360, 351, 120, 108].map(part => new Date(now.getTime() - Math.floor(spanMs * part / 360)).toISOString());
  const turn = openChat(history, { conversationId, title: question, at: asked });
  turn({ key: "roster", text: question, asked, answered, usage: measured(6_420, 118) }, () => pendingReply(roster));
  let issued: AssistantProposalSnapshot | undefined;
  turn({ key: "start", text: `Start a Separations dry run for document ${proposedDocument}.`, asked: requested, answered: proposed, usage: measured(6_910, 74) },
    ({ revision, messageId }) => {
      const draft = { label: `Start ${descriptor.label}`, dryRun: true, effect: startEffect(descriptor, true),
        options: { browserMode: "headless" as const, captureBrowserScreenshots: false, priority: "interactive" as const },
        rows: [{ id: id("proposal-row"), ordinal: 1, title: proposedDocument, display: { kind: "document" as const, documentNumber: proposedDocument },
          operation: AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: descriptor.id,
            submission: { documentNumber: proposedDocument }, reviewed: sha256Hex("relay-docs-demo-proposal") }) }] };
      const base = { id: id("proposal"), profileId, conversationId, revision, renderedMessageId: id("start-reply"), sourceMessageId: messageId,
        createdAt: proposed, ...proposalStep(draft), options: draft.options, rows: draft.rows };
      issued = AssistantProposalSnapshotSchema.parse({ ...base, renderedDigest: assistantProposalDigest(base) });
      return { kind: "proposal", actionId: issued.id, modelText: `Proposed a Separations dry run for document ${proposedDocument}.`, parts: assistantProposalParts(draft) };
    });
  if (issued !== undefined) proposals.issue(issued);
}

export function seedDemoContent(database: Pick<AuthorityDatabase, "authority" | "withAuthorityTransaction">, seed: Seed): void {
  const { authority } = database;
  const roster = database.withAuthorityTransaction(() => seedWorkbooks(authority.workbooks, seed));
  seedChat(authority, seed, roster);
}

export function everydayHistory(now: Date, profileId: string): CopyHistorySeed {
  return {
    fromDay: searchPartitionDay(new Date(now.getTime() - 89 * 86_400_000)),
    build: existing => previewSeedPlan(demoPlan(planCopySeed({ now, existing, modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
      profileId, buildId: COPY_HISTORY_SEED_BUILD, inputFor: demoRunInput }))),
  };
}
