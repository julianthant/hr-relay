import { afterEach, expect, it } from "vitest";
import { demoPeople } from "../../../scripts/seeds/everyday-runs.js";
import { seedDemoContent } from "../../../scripts/seeds/everyday.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { projectWorkbookCompatibilityFromRepository } from "../../../src/backend/workbooks/workbook-library-service.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { SavedWorkbookSchema } from "../../../src/models/dashboard/workbooks.js";
import { deriveStableUuid } from "../../../src/rules/identity/identifiers.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { kronosPayRuleWorkflow } from "../../../src/workflows/kronos-pay-rule/workflow.js";
import { openBoundDatabaseFixture } from "../../support/helpers/admission-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const day = new Date("2026-11-24T20:00:00.000Z"), nextDay = new Date("2026-11-25T20:00:00.000Z");
const roster = "Sample Work Study Roster.xlsx", lookup = "Sample Person Lookup Results.xlsx";

async function openDemo() {
  const fixture = await openBoundDatabaseFixture("demo-store-test", manualClock(nextDay));
  cleanups.push(() => fixture.close());
  fixture.database.bindAssistantEpoch(() => 1);
  const { authority } = fixture.database, profileId = fixture.database.getMeta().profileId;
  const chat = (now: Date) => {
    const at = now.toISOString(), { chats } = authority.assistantHistory.list(at);
    return { chats, kinds: chats.flatMap(({ id }) => authority.assistantHistory.conversation(id, at)?.messages ?? []).map(row => row.kind) };
  };
  return { authority, profileId, chat, seed: (now: Date, target = authority) => seedDemoContent(target, { now, profileId }) };
}

it("replaces the workbooks and chat an earlier demo seed left", async () => {
  const { authority, chat, seed } = await openDemo(), at = day.toISOString();
  const oldId = deriveStableUuid("relay-docs-demo", roster);
  const values = [["Name", "EID", "Email", "Award status"], ["Sample, Sam", "00000001", "sam.sample@example.test", "Verified"]];
  authority.workbooks.create(SavedWorkbookSchema.parse({ libraryId: oldId, version: 1, createdAt: at, savedAt: at, workbook: {
    name: roster, libraryId: oldId, themes: [], hasFormulas: false, sheets: [{ id: "roster", name: "Roster", hidden: [], width: 4, headerRow: 1,
      rows: values.map((cells, index) => ({ id: `row-${index + 1}`, cells: cells.map(value => ({ value })) })) }] } }));
  const oldChat = deriveStableUuid("relay-docs-demo", "assistant");
  expect(authority.assistantHistory.apply({ operation: "import", conversationId: oldChat, title: "Review today’s sample queue", draft: "", composer: "",
    notice: null, total: 1, start: 1, messages: [{ messageId: deriveStableUuid(oldChat, "0"), role: "operator", text: "Where is the roster?" }] }, at).state).toBe("saved");

  seed(day);

  const catalog = authority.workbooks.catalog(), current = catalog.find(book => book.name === roster);
  expect(catalog).toHaveLength(8);
  expect(new Set(catalog.map(book => book.name)).size).toBe(8);
  expect(authority.workbooks.libraryState(oldId).removed).toBe(true);
  expect(current).toMatchObject({ rowCount: demoPeople.length, state: { pinned: true, tags: ["Work Study", "Fall 2026"], origin: { kind: "local" } } });
  const { chats, kinds } = chat(day);
  expect(chats.map(({ id }) => id)).not.toContain(oldChat);
  expect(kinds).toEqual(["turn", "answer", "turn", "proposal"]);
  const transcript = JSON.stringify(authority.assistantHistory.conversation(chats[0]?.id ?? "", at));
  expect(JSON.stringify(authority.assistantHistory.conversation(chats[0]?.id ?? "", at))).toContain(current?.libraryId);
  expect(transcript).toContain("Stops before the commit: Clear Pending Terminations.");
  expect(transcript).toContain("Reply yes to start this dry run, or tell me what to change.");
  expect(transcript).not.toContain("Reply yes to file it");
});

it("offers the mapped election worksheet to Kronos Pay Rules in Start", async () => {
  const { authority, seed } = await openDemo();
  seed(day);
  const book = authority.workbooks.catalog().find(entry => entry.name === "Sample Overtime Elections.xlsx");
  expect(book).toBeDefined();
  const { workflows } = projectWorkbookCompatibilityFromRepository(authority.workbooks, [kronosPayRuleWorkflow]);
  expect(workflows[0]?.sources).toEqual([expect.objectContaining({ libraryId: book?.libraryId, sheetId: "roster" })]);
});

it("binds the lookup workbook to the run a next-day refresh keeps", async () => {
  const { authority, profileId, chat, seed } = await openDemo();
  seed(day);
  const before = authority.workbooks.catalog().find(book => book.name === lookup);
  seed(nextDay);
  seed(nextDay);

  const run = planCopySeed({ now: nextDay, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId,
    buildId: COPY_HISTORY_SEED_BUILD }).runs.find(row => row.workflow.id === "person-lookup" && row.state === "succeeded");
  const catalog = authority.workbooks.catalog(), books = catalog.filter(book => book.name === lookup);
  expect(catalog).toHaveLength(8);
  expect(books).toHaveLength(1);
  expect(books[0]?.libraryId).not.toBe(before?.libraryId);
  expect(books[0]?.state.origin).toMatchObject({ kind: "workflow", runId: run?.run.envelope.runId,
    partitionDay: searchPartitionDay(new Date(run?.run.envelope.enqueuedAt ?? "")) });
  expect(chat(nextDay)).toMatchObject({ chats: [{}], kinds: ["turn", "answer", "turn", "proposal"] });
});

it("finishes a chat whose seed stopped before the proposal was issued", async () => {
  const { authority, chat, seed } = await openDemo();
  const stopped = { ...authority, assistantProposals: { ...authority.assistantProposals, issue() { throw new Error("stopped"); } } };
  expect(() => { seed(day, stopped); }).toThrow("stopped");
  expect(chat(day).kinds).toEqual(["turn", "answer", "turn", "proposal"]);

  seed(day);

  const { chats, kinds } = chat(day);
  expect(chats).toHaveLength(1);
  expect(kinds).toEqual(["turn", "answer", "turn", "proposal"]);
  expect(authority.assistantProposals.read(deriveStableUuid(chats[0]?.id ?? "", "proposal"))?.lifecycle.state).toBe("open");
});
