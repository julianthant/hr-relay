import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { assistantProposalParts, proposalStep, startEffect } from "../../src/backend/assistant/typed-proposals.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { COPY_HISTORY_SEED_BUILD, type CopyHistorySeed } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { AssistantProposalOperationSchema, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantM1Settlement, type AssistantProposalSnapshot } from "../../src/models/dashboard/assistant.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { WorkbookLibraryOriginSchema } from "../../src/models/dashboard/workbook-library.js";
import { SavedWorkbookSchema } from "../../src/models/dashboard/workbooks.js";
import { spreadsheetField } from "../../src/models/fields/workbook-fields.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../src/models/workflows/onboarding/input.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { demoPeople, demoPersonName, demoPlan, previewSeedPlan } from "./everyday-runs.js";
import { planCopySeed } from "../profiles/seed-copy.js";

export function demoRunInput(workflowId: string, state: string): unknown {
  if (workflowId === "person-lookup") return { name: demoPersonName(state === "needs-review" ? "interrupted" : state) };
  if (workflowId !== "onboarding") return undefined;
  const email = demoPeople[1][2];
  const { row } = ONBOARDING_INPUT_EXAMPLE.roster;
  return { ...ONBOARDING_INPUT_EXAMPLE, email, roster: { state: "resolved", row: {
    binding: { ...row.binding, rowKey: { ...row.binding.rowKey, email } }, references: { ...row.references, legalName: demoPeople[1][0] },
  } } };
}

type Authority = AuthorityDatabase["authority"];
type Seed = Readonly<{ now: Date; profileId: string }>;
const demoId = (...parts: string[]) => deriveStableUuid("relay-docs-demo", parts.join("/"));

const books = [
  ["Sample Work Study Roster.xlsx", "Award status", ["Verified", "Pending review", "Verified", "Not awarded"], ["Work Study", "Fall 2026"], true, 2],
  ["Sample Onboarding Tracker.xlsx", "Next step", ["Review complete", "Review hiring plan", "Verify I-9", "Send offer"], ["Onboarding"], true, 26],
  ["Sample Person Lookup Results.xlsx", "HR status", ["Active", "Active", "Inactive", "Active"], [], false, 5],
  ["Sample Separations Log.xlsx", "Separation status", ["Filed", "Waiting on timecard", "Filed", "Needs review"], ["Separations"], false, 74],
  ["Sample Emergency Contacts.xlsx", "Form status", ["Updated", "Scan to review", "Updated", "Missing phone"], ["Emergency Contact"], false, 196],
  ["Sample Hiring Plan.xlsx", "Plan status", ["Approved", "Draft", "Approved", "Waiting on budget"], ["Onboarding", "Fall 2026"], false, 410],
  ["Sample Timekeeper Contacts.xlsx", "Timecard group", ["Group A", "Group B"], [], false, 1130],
] as const;
const [rosterBook, onboardingBook, lookupBook] = books;
const bookState = (states: readonly string[], index: number) => states[index % states.length];

function lookupOrigin({ now, profileId }: Seed) {
  const run = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId,
    buildId: COPY_HISTORY_SEED_BUILD }).runs.find(row => row.workflow.id === "person-lookup" && row.state === "succeeded");
  if (run === undefined) throw new Error("docs-demo-lookup-run-missing");
  const { runId, enqueuedAt } = run.run.envelope;
  return WorkbookLibraryOriginSchema.parse({ kind: "workflow", runId, partitionDay: searchPartitionDay(new Date(enqueuedAt)), workflowId: run.workflow.id,
    workflowLabel: run.workflow.label, rowCount: demoPeople.length, rowSubject: "person" });
}

function onboardingSheet(column: string, states: readonly string[]) {
  const fields = ["livedName", "transactionNumber", "eid", "fullName", "email", "firstName", "lastName", "middleName",
    "roster.livedFirstName", "roster.livedLastName", "roster.livedMiddleName", "roster.notes"];
  const headers = fields.map(field => field === "roster.notes" ? column : spreadsheetField(field).label);
  const rows = demoPeople.map(([name, eid, email], index) => {
    const [last, first] = name.split(" ");
    const lived = index === 0 ? "Sammy" : first;
    return [`${lived} ${last}`, `T${String(9000001 + index).padStart(9, "0")}`, index === 0 ? "" : eid,
      `${first} ${last}`, email, first, last, "", lived, last, "", bookState(states, index)];
  });
  const columnBindings = fields.map((fieldId, index) => ({
    id: `column-${index}`, sourceColumn: index, sourceHeader: headers[index], fieldId, basis: "manual" as const,
  }));
  return { values: [headers, ...rows], columnBindings };
}

function seedWorkbooks(repository: Authority["workbooks"], seed: Seed): string {
  const at = seed.now.toISOString(), current = new Map<string, string>();
  for (const [name, column, states, tags, pinned, hours] of books) {
    const tracker = name === onboardingBook[0] ? onboardingSheet(column, states) : undefined;
    const values = tracker?.values ?? [["Name", "EID", "Email", column], ...demoPeople.map((person, index) => [...person, bookState(states, index)])];
    const mapping = tracker === undefined ? {} : { columnBindings: tracker.columnBindings };
    const origin = name === lookupBook[0] ? lookupOrigin(seed) : { kind: "local" as const };
    const libraryId = demoId(name, sha256Hex(canonicalJsonStringify({ values, tags, pinned, origin, ...mapping })));
    current.set(name, libraryId);
    if (repository.read(libraryId) === undefined) {
      const savedAt = new Date(seed.now.getTime() - hours * 3_600_000).toISOString();
      const workbook = { name, libraryId, themes: [], hasFormulas: false,
        sheets: [{ id: "roster", name: "Roster", hidden: [], width: values[0]?.length, headerRow: 1, ...mapping,
          rows: values.map((cells, index) => ({ id: `row-${index + 1}`, cells: cells.map(value => ({ value })) })) }] };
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
  const roster = current.get(rosterBook[0]);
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
    history.apply({ operation: "clear", conversationId: chat.id, expectedRevision: chat.revision, expectedEditToken: chat.editToken }, at);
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
  const pending = demoPeople.filter((_, index) => bookState(rosterBook[2], index) === "Pending review");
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
