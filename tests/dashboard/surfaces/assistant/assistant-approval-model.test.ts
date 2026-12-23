import assert from "node:assert/strict";
import { it } from "vitest";
import { approvalView } from "../../../../src/dashboard/surfaces/assistant/assistant-approval-model.js";
import type { ReplyProposal, SaidPart } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantSessionViewSchema, type AssistantInline } from "../../../../src/models/dashboard/assistant.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";

const RUNS = ["00000000-0000-4000-8000-000000000061", "00000000-0000-4000-8000-000000000062"].map(id => RunIdSchema.parse(id));
const AT = "2026-11-26T09:31:00.000Z";
const OPEN: ReplyProposal = { from: 0, state: "open" };
const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const value = (text: string): AssistantInline => ({ kind: "value", value: text });
const text = (...runs: AssistantInline[]): SaidPart => ({ kind: "text", runs });
const PEOPLE = ["Sample, Avery", "Vega, Morgan"];
const LIST: SaidPart = { kind: "bullets", items: PEOPLE.map((name, index) => [value(name), plain(" · EID "), value(String(10101010 * (index + 1)))]) };
const target = (runId: string) => ({ kind: "run" as const, runId, day: "2026-11-26", section: "logs" as const });
const link = (index: number) => ({ kind: "link", label: PEOPLE[index], target: target(RUNS[index]) });
const session = (index: number) => ({ kind: "session" as const, runId: RUNS[index], label: PEOPLE[index], meta: "queued" });
const SESSIONS = new Map(RUNS.map((runId, index) => [runId, AssistantSessionViewSchema.parse({ runId, label: PEOPLE[index], workflow: "Emergency Contact", target: target(runId) })]));
const answered = (indexes: readonly number[], whole: boolean): ReplyProposal =>
  ({ from: 0, state: "answered", answer: { messageId: RUNS[0], at: AT }, started: { runs: indexes.map(session), whole } });
const shown = (proposal: ReplyProposal, title: SaidPart = text(bold("Start Emergency Contact"))) =>
  approvalView([title, LIST], text(plain("Reply yes to save all 2, or tell me which to skip or change.")), proposal, SESSIONS);
const tables = ({ blocks }: ReturnType<typeof approvalView>) => blocks.flatMap(block => block.kind === "table" ? [block.table] : []);

it.each([
  { effect: "Runs for real and saves.", request: "Reply yes to save all 3, or tell me which to skip or change.", ask: "Reply yes to save all 3, or tell me which to skip or change." },
  { effect: "Runs for real and saves.", request: "Reply yes to start this run, or tell me what to change.", ask: "Reply yes to start this run and save, or tell me what to change." },
  { effect: "Stops before the commit: Clear Pending Terminations.", request: "Reply yes to start this dry run, or tell me what to change.", ask: "Reply yes to start this dry run, or tell me what to change." },
  { effect: "Reads data and saves nothing.", request: "Reply yes to start, or tell me what to change.", ask: "Reply yes to start this lookup, or tell me what to change." },
  { effect: "Reads data and saves nothing.", request: "Reply yes to start all 3, or tell me which to skip or change.", ask: "Reply yes to start all 3 lookups, or tell me which to skip or change." },
])("says what a yes does in the request instead of a line: $ask", ({ effect, request, ask }) => {
  const view = approvalView([text(plain("Runs in a hidden browser, screenshots on.")), text(plain(effect))], text(plain(request)), OPEN, undefined);
  assert.equal(view.ask, ask);
  assert.deepEqual(view.blocks, []);
  assert.equal(view.browser, undefined);
});

it("keeps the effect line when the request cannot name it", () => {
  const saves = text(plain("Runs for real and saves.")), view = approvalView([saves], text(plain("Check 4 people? Reply yes to start.")), OPEN, undefined);
  assert.equal(view.ask, "Check 4 people? Reply yes to start.");
  assert.deepEqual(view.blocks, [saves]);
});

it.each([
  { line: "Runs in a visible browser, screenshots on.", shown: "Visible" },
  { line: "Runs in a hidden browser, screenshots off.", shown: "Hidden, no screenshots" },
])("shows the browser only when it differs from usual: $shown", ({ line, shown: words }) => {
  const view = approvalView([text(plain(line))], text(plain("Reply yes to save all 3, or tell me which to skip or change.")), OPEN, undefined);
  assert.deepEqual(view.browser, { label: "Browser", value: [plain(words)] });
});

it("asks in one sentence that counts the people, and says a dry run saves nothing", () => {
  assert.equal(tables(shown(OPEN))[0].title, "Start Emergency Contact for 2 people?");
  assert.equal(tables(shown(OPEN, text(plain("Dry run, saves nothing. "), bold("Start Emergency Contact"))))[0].title, "Start a dry run of Emergency Contact for 2 people? Saves nothing.");
});

it("keeps the approved table and links each row to its run", () => {
  const view = shown(answered([0, 1], true)), [table, ...more] = tables(view);
  assert.equal(table.title, "Started Emergency Contact");
  assert.deepEqual(table.names, ["Person", "Employee ID"]);
  assert.deepEqual(table.rows, [[[link(0)], [value("10101010")]], [[link(1)], [value("20202020")]]]);
  assert.deepEqual([more, view.linked], [[], true]);
});

it("counts only the runs that started and leaves the other rows without a link", () => {
  const [table] = tables(shown(answered([1], false)));
  assert.equal(table.title, "Started Emergency Contact for 1 of 2 people");
  assert.deepEqual(table.rows.map(([name]) => name), [[value("Sample, Avery")], [link(1)]]);
});

it("claims no started run when none was recorded", () => {
  const view = shown({ from: 0, state: "answered", answer: { messageId: RUNS[0], at: AT } });
  assert.equal(view.linked, false);
  assert.equal(tables(view)[0].title, "Start Emergency Contact for 2 people");
});

it("links no row whose name is there more than once, and still lists every started run", () => {
  const twice: SaidPart = { kind: "bullets", items: [0, 0, 1].map((person, index) => [value(PEOPLE[person]), plain(" · EID "), value(String(10101010 + index))]) };
  const view = approvalView([text(bold("Start Emergency Contact")), twice], undefined, answered([0, 1], false), SESSIONS), [table, rest] = tables(view);
  assert.equal(table.title, "Started Emergency Contact for 2 of 3 people");
  assert.deepEqual(table.rows.map(([name]) => name), [[value("Sample, Avery")], [value("Sample, Avery")], [link(1)]]);
  assert.deepEqual(rest.rows, [[[link(0)]]]);
});

it("links no row when two runs carry its name", () => {
  const same = new Map([...SESSIONS].map(([runId, held]) => [runId, { ...held, label: PEOPLE[0] }]));
  const view = approvalView([text(bold("Start Emergency Contact")), LIST], undefined, answered([0, 1], false), same), [table, rest] = tables(view);
  assert.equal(table.title, "Started Emergency Contact for 1 of 2 people");
  assert.deepEqual(table.rows.map(([name]) => name), [[value("Sample, Avery")], [value("Vega, Morgan")]]);
  assert.equal(rest.rows.length, 2);
});

it("counts only the files that can start", () => {
  const files: SaidPart = { kind: "bullets", items: [[value("scan.pdf"), plain(" · 3 pages")],
    [value("long.pdf"), plain(" · 121 pages · Skipped: Over the 120-page limit. Split it and send again.")]] };
  const title = text(bold("Start Emergency Contact")), ask = text(plain("Reply yes to start this run."));
  const [open] = tables(approvalView([title, files], ask, OPEN, undefined));
  assert.equal(open.title, "Start Emergency Contact for 1 file?");
  assert.deepEqual(open.rows[1], [[value("long.pdf")], [plain("121 pages")], [plain("Over the 120-page limit. Split it and send again.")]]);
  assert.equal(tables(approvalView([title, files], ask, answered([0], true), SESSIONS))[0].title, "Started Emergency Contact");
});

const SAVES = "Runs for real and saves.", READS = "Reads data and saves nothing.", DRY = "Stops before the commit: Clear Pending Terminations.", ACTS = "Changes only this run in the queue.";
const steps = (...effects: readonly string[]) => {
  const said = effects.flatMap((effect, index) => [text(bold(`Start Step ${String(index + 1)}`)), LIST, text(plain(effect))]);
  const view = approvalView(said, text(plain("Reply yes to approve these steps.")), OPEN, undefined);
  return { ask: view.ask, titles: tables(view).map(({ title }) => title), lines: view.blocks.flatMap(block => block.kind === "text" ? block.runs : []) };
};

it.each([
  { effects: [READS, READS], ask: "Reply yes to approve these steps and save nothing." },
  { effects: [DRY, DRY], ask: "Reply yes to approve these steps and save nothing." },
  { effects: [SAVES, SAVES], ask: "Reply yes to approve these steps and save." },
])("leaves the step titles alone when all steps do the same: $ask", ({ effects, ask }) => {
  assert.deepEqual(steps(...effects), { ask, titles: ["Start Step 1 for 2 people?", "Start Step 2 for 2 people?"], lines: [] });
});

it.each([
  { effects: [SAVES, READS], ask: "Reply yes to approve these steps and save.", says: [" Saves.", " Saves nothing."], lines: [] },
  { effects: [DRY, SAVES], ask: "Reply yes to approve these steps and save.", says: [" Saves nothing.", " Saves."], lines: [] },
  { effects: [READS, DRY], ask: "Reply yes to approve these steps and save nothing.", says: [" Saves nothing.", " Saves nothing."], lines: [] },
  { effects: [READS, ACTS], ask: "Reply yes to approve these steps.", says: [" Saves nothing.", ""], lines: [plain(ACTS)] },
  { effects: [SAVES, ACTS], ask: "Reply yes to approve these steps and save.", says: [" Saves.", ""], lines: [plain(ACTS)] },
])("says in each title whether the step saves when the steps differ: $effects", ({ effects, ask, says, lines }) => {
  assert.deepEqual(steps(...effects), { ask, titles: says.map((said, index) => `Start Step ${String(index + 1)} for 2 people?${said}`), lines });
});

it.each([
  { effect: SAVES, request: "Reply yes to start these lookups, or tell me what to change." },
  { effect: READS, request: "Reply yes to save all 3, or tell me which to skip or change." },
  { effect: DRY, request: "Reply yes to file it, or tell me what to change." },
  { effect: SAVES, request: "Reply yes to start this and save nothing, or tell me what to change." },
])("keeps the effect line when the request names another effect: $request", ({ effect, request }) => {
  const line = text(plain(effect)), view = approvalView([line], text(plain(request)), OPEN, undefined);
  assert.equal(view.ask, request);
  assert.deepEqual(view.blocks, [line]);
});
