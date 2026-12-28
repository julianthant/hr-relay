import { afterEach, expect, it } from "vitest";
import { demoPeople } from "../../../scripts/seeds/everyday-runs.js";
import { demoRunInput } from "../../../scripts/seeds/everyday-inputs.js";
import { everydayHistory, seedDemoContent } from "../../../scripts/seeds/everyday.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { createAssistantActivityQuery } from "../../../src/backend/assistant/activity.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { SavedWorkbookSchema } from "../../../src/models/dashboard/workbooks.js";
import { OnboardingCanonicalInput } from "../../../src/models/workflows/onboarding/input.js";
import { deriveStableUuid } from "../../../src/rules/identity/identifiers.js";
import { manualClock } from "../../../src/rules/time/clock.js";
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
  const seed = (now: Date, target = authority) => {
    seedDemoContent({ authority: target, withAuthorityTransaction: work => fixture.database.withAuthorityTransaction(work) }, { now, profileId });
  };
  const activity = (now: Date) => createAssistantActivityQuery({ database: fixture.database, clock: manualClock(now), assertCurrent: () => undefined,
    workflowLabel: id => WORKFLOW_MODULES.find(({ descriptor }) => descriptor.id === id)?.descriptor.label }).read();
  return { authority, profileId, chat, seed, activity };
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
  expect(catalog).toHaveLength(7);
  expect(new Set(catalog.map(book => book.name)).size).toBe(7);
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

it("saves the lookup workbook with only the person its run found, when that run finished", async () => {
  const { authority, profileId, seed } = await openDemo();
  seed(day);
  const run = planCopySeed({ now: day, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId,
    buildId: COPY_HISTORY_SEED_BUILD, inputFor: demoRunInput }).runs.find(row => row.workflow.id === "person-lookup" && row.state === "succeeded")?.run;
  const entry = authority.workbooks.catalog().find(book => book.name === lookup);
  const saved = authority.workbooks.read(entry?.libraryId ?? "");
  expect(entry?.state.origin).toMatchObject({ kind: "workflow", runId: run?.envelope.runId, rowCount: 1, rowSubject: "person" });
  expect(saved?.workbook.sheets[0]?.rows.map(row => row.cells.map(cell => cell.value))).toEqual([
    ["Name", "EID", "Email", "HR status"], ["Synthetic Sam", "10000001", "sam.synthetic@example.test", "Active"]]);
  expect(run?.input.parsed.value).toMatchObject({ name: "Synthetic Sam" });
  expect(saved?.savedAt).toBe(run?.updatedAt);
});

it("links every Onboarding run to its hire's row in the saved tracker", async () => {
  const { authority, profileId, seed } = await openDemo();
  seed(day);
  const runs = everydayHistory(day, profileId).build([]).runs.filter(({ run }) => run.envelope.workflow === "onboarding");
  expect(runs.length).toBeGreaterThan(1);
  for (const { run } of runs) {
    const { email, roster: chosen } = OnboardingCanonicalInput.parse(run.input.parsed.value);
    if (chosen.state !== "resolved") throw new Error("sample onboarding roster row missing");
    const { binding, references } = chosen.row;
    const tracker = authority.workbooks.read(binding.workbookId);
    const row = tracker?.workbook.sheets.find(sheet => sheet.id === binding.sheetId)?.rows.find(candidate => candidate.id === binding.rowId);
    expect(tracker?.workbook.name).toBe("Sample Onboarding Tracker.xlsx");
    expect(row?.cells.map(cell => cell.value).slice(0, 3)).toEqual([run.displayName, expect.stringMatching(/^10\d{6}$/u), email]);
    expect(references.legalName).toBe(run.displayName);
    expect(Date.parse(binding.capturedAt)).toBeLessThanOrEqual(Date.parse(run.envelope.enqueuedAt));
    expect(Date.parse(tracker?.savedAt ?? "")).toBeLessThan(Date.parse(binding.capturedAt));
  }
});

it("tells the sample chat in order, titled by its first question, about a document no run holds", async () => {
  const { authority, profileId, chat, seed } = await openDemo(), at = day.toISOString();
  seed(day);
  const [saved] = chat(day).chats;
  const messages = authority.assistantHistory.conversation(saved?.id ?? "", at)?.messages ?? [];
  const times = messages.map(message => Date.parse(message.at));
  expect(saved?.title).toBe("Who on the Work Study roster is still pending review?");
  expect(times).toEqual([...new Set(times)].sort((left, right) => left - right));
  expect(times.at(-1)).toBeLessThanOrEqual(day.getTime());
  expect(JSON.stringify(messages[1])).toContain("10000002");
  const usage = messages.flatMap(({ payload: { recording } }) => recording.kind === "accepted-turn" ? [recording.usage] : []);
  expect(usage).toEqual([6_538, 6_984].map(totalTokens => expect.objectContaining({ state: "measured", totalTokens, callCount: 2 })));
  const proposal = authority.assistantProposals.read(deriveStableUuid(saved?.id ?? "", "proposal"));
  const [row] = proposal?.snapshot.rows ?? [];
  if (row?.display.kind !== "document") throw new Error("sample proposal document missing");
  const { documentNumber } = row.display;
  expect(row).toMatchObject({ title: documentNumber, operation: { workflowId: "separations", submission: { documentNumber } } });
  expect(JSON.stringify(messages.slice(2))).toContain(`document ${documentNumber}`);
  expect(JSON.stringify(messages.slice(2))).not.toContain("Synthetic ");
  expect(proposal?.snapshot.createdAt).toBe(messages[3]?.at);
  const held = everydayHistory(day, profileId).build([]).runs.map(({ run }) => run.input.raw);
  expect(held).not.toContainEqual(expect.objectContaining({ documentNumber }));
});

it.each([
  { at: "2026-11-24T08:00:00.000Z", when: "at midnight", moments: 1 },
  { at: "2026-11-24T08:01:00.000Z", when: "a minute after midnight", moments: 4 },
  { at: "2026-11-24T08:05:00.000Z", when: "five minutes after midnight", moments: 4 },
  { at: "2026-03-08T08:01:00.000Z", when: "after midnight on the day clocks go forward", moments: 4 },
  { at: "2026-11-01T07:01:00.000Z", when: "after midnight on the day clocks go back", moments: 4 },
])("keeps the sample chat in order on today's Pacific date when seeded $when", async ({ at, moments }) => {
  const { authority, chat, seed, activity } = await openDemo(), now = new Date(at), today = searchPartitionDay(now);
  seed(now);
  const [saved] = chat(now).chats;
  const messages = authority.assistantHistory.conversation(saved?.id ?? "", at)?.messages ?? [];
  const times = messages.map(message => Date.parse(message.at));
  expect(searchPartitionDay(new Date(saved?.createdAt ?? ""))).toBe(today);
  expect(times.map(time => searchPartitionDay(new Date(time)))).toEqual([today, today, today, today]);
  expect(times).toEqual(times.toSorted((left, right) => left - right));
  expect(new Set(times).size).toBe(moments);
  expect(times.at(-1)).toBeLessThanOrEqual(now.getTime());
  const { day: shown, rows } = activity(now);
  expect(shown).toBe(today);
  expect(rows).toContainEqual(expect.objectContaining({ label: "Proposed: Start Separations (dry run)", at: messages[3]?.at }));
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
  expect(catalog).toHaveLength(7);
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
