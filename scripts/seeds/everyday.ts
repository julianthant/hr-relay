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
import { bookContent, bookState, demoId, lookupBook, namedPerson, rosterBook, sampleBooks, sampleRowId, sampleSheetId } from "./everyday-books.js";
import { demoRunInput } from "./everyday-inputs.js";
import { demoPeople, demoPlan, previewSeedPlan } from "./everyday-runs.js";
import { planCopySeed } from "../profiles/seed-copy.js";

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
const usage = { state: "measured" as const, inputTokens: 0, outputTokens: 0, totalTokens: 0, callCount: 0 };

function seedChat({ assistantHistory: history, assistantProposals: proposals }: Authority, { now, profileId }: Seed, roster: string): void {
  const at = now.toISOString(), conversationId = demoId("assistant-proposal", roster), id = (part: string) => deriveStableUuid(conversationId, part);
  history.reclaimExpired(at);
  const complete = proposals.read(id("proposal")) !== undefined;
  for (const chat of history.list(at).chats) {
    if (chat.id === conversationId && complete) continue;
    history.apply({ operation: "clear", conversationId: chat.id, expectedRevision: chat.revision }, at);
  }
  if (complete) return;
  const created = history.apply({ operation: "create", conversationId, title: "Review today’s sample queue" }, at);
  if (created.state !== "saved") throw new Error("docs-demo-chat-not-saved");
  let revision = created.revision;
  type Reply = Pick<NonNullable<AssistantM1Settlement["reply"]>, "kind" | "parts" | "actionId">;
  const turn = (key: string, text: string, reply: (accepted: { revision: number; messageId: string }) => Reply) => {
    const messageId = id(`${key}-ask`);
    const accepted = history.accept({ conversationId, expectedRevision: revision, messageId, text, modelText: text, subjectRef: null,
      attachments: [], proposalAnswer: null, now: at });
    if (accepted.state !== "accepted") throw new Error("docs-demo-chat-not-saved");
    const settled = history.settle(accepted, { delivery: "answered", usage,
      reply: { id: id(`${key}-reply`), modelText: "Sample reply.", ...reply({ revision: accepted.revision, messageId }) } }, at);
    if (settled === undefined) throw new Error("docs-demo-chat-not-saved");
    revision = settled;
  };
  const pending = demoPeople.filter((_, index) => bookState(rosterBook, index) === "Pending review");
  turn("roster", "Who on the Work Study roster is still pending review?", () => ({ kind: "answer", parts: [
    { kind: "text", runs: [plain(`${String(pending.length)} people on `),
      { kind: "link", label: "Sample Work Study Roster", target: { kind: "workbook", libraryId: roster } }, plain(" are pending review:")] },
    { kind: "bullets", items: pending.map(([name, eid]) => [{ kind: "value", value: name }, plain(" · EID "), { kind: "value", value: eid }]) }] }));
  const descriptor = WORKFLOW_MODULES.find(module => module.descriptor.id === "separations")?.descriptor;
  if (descriptor === undefined) throw new Error("docs-demo-workflow-missing");
  const [person] = demoPeople[4], documentNumber = "4510";
  let issued: AssistantProposalSnapshot | undefined;
  turn("start", `Start a Separations dry run for ${person}, document ${documentNumber}.`, ({ revision: rendered, messageId }) => {
    const draft = { label: `Start ${descriptor.label}`, dryRun: true, effect: startEffect(descriptor, true),
      options: { browserMode: "headless" as const, captureBrowserScreenshots: false, priority: "interactive" as const },
      rows: [{ id: id("proposal-row"), ordinal: 1, title: person, display: { kind: "document" as const, documentNumber },
        operation: AssistantProposalOperationSchema.parse({ kind: "workflow-start", workflowId: descriptor.id, submission: { documentNumber },
          reviewed: sha256Hex("relay-docs-demo-proposal") }) }] };
    const base = { id: id("proposal"), profileId, conversationId, revision: rendered, renderedMessageId: id("start-reply"), sourceMessageId: messageId,
      createdAt: at, ...proposalStep(draft), options: draft.options, rows: draft.rows };
    issued = AssistantProposalSnapshotSchema.parse({ ...base, renderedDigest: assistantProposalDigest(base) });
    return { kind: "proposal", actionId: issued.id, parts: assistantProposalParts(draft) };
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
