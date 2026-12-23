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
