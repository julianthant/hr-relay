import assert from "node:assert/strict";
import { it } from "vitest";
import { approvalView } from "../../../../src/dashboard/surfaces/assistant/assistant-approval-model.js";
import type { ReplyProposal, SaidPart } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { lineText } from "../../../../src/dashboard/surfaces/assistant/assistant-table-model.js";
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
const notes = ({ blocks }: ReturnType<typeof approvalView>) => blocks.map(block => {
  if (block.kind === "table") return `${block.table.title ?? ""} ${block.table.note ?? ""}`.trim();
  return block.kind === "text" ? lineText(block.runs) : "";
});
const tables = ({ blocks }: ReturnType<typeof approvalView>) => blocks.flatMap(block => block.kind === "table" ? [block.table] : []);

const HIDDEN = "Runs in a hidden browser, screenshots off.", VISIBLE = "Runs in a visible browser, screenshots on.";
const DRY_START = [plain("Dry run, saves nothing. "), bold("Start Emergency Contact")], START = [bold("Start Emergency Contact")];
it.each([
  { title: START, lines: [HIDDEN, "Runs for real and saves."], request: "Reply yes to save all 2, or tell me which to skip or change.",
    said: "Start Emergency Contact for 2 people with the browser hidden and no screenshots? Saves. Reply yes to save all 2." },
  { title: START, lines: [VISIBLE, "Roster · Synthetic roster, People", "Skip OnBase filing.", "Runs for real and saves."], request: "Reply yes to start all 2 runs.",
    said: "Start Emergency Contact for 2 people with the browser visible and screenshots on? Saves. Roster: Synthetic roster, People. Skip OnBase filing. Reply yes to start." },
  { title: DRY_START, lines: [HIDDEN, "Stops before the commit: Clear Pending Terminations."], request: "Reply yes to start all 2 dry runs, or tell me which to skip or change.",
    said: "Start a dry run of Emergency Contact for 2 people with the browser hidden and no screenshots? Saves nothing. Reply yes to start." },
  { title: START, lines: ["Runs in a hidden browser, screenshots on.", "Reads data and saves nothing."], request: "Reply yes to start, or tell me what to change.",
    said: "Start Emergency Contact for 2 people with the browser hidden and screenshots on? Saves nothing. Reply yes to start." },
  { title: [bold("Rerun Emergency Contact")], lines: [VISIBLE, "Runs for real and saves."], request: "Reply yes to file it, or tell me what to change.",
    said: "Rerun Emergency Contact for 2 people with the browser visible and screenshots on? Saves. Reply yes to file it." },
  { title: [bold("Pause Emergency Contact")], lines: ["Changes only this run in the queue."], request: "Reply yes to make this change, or tell me what to change.",
    said: "Pause Emergency Contact? Changes only this run in the queue. Reply yes to make this change." },
])("says everything above the table and nothing after it: $said", ({ title, lines, request, said }) => {
  const view = approvalView([text(...title), LIST, ...lines.map(line => text(plain(line)))], text(plain(request)), OPEN, undefined);
  assert.deepEqual(notes(view), [said]);
  assert.equal(tables(view).length, 1);
});

it("keeps every word of a request that has no title", () => {
  const saves = text(plain("Runs for real and saves.")), view = approvalView([saves], text(plain("Check 4 people? Reply yes to start.")), OPEN, undefined);
  assert.deepEqual(notes(view), ["Runs for real and saves. Check 4 people? Reply yes to start."]);
});

it("keeps the options of a closed proposal in its title and asks for nothing", () => {
  const said = [text(...START), LIST, ...[VISIBLE, "Skip OnBase filing.", "Runs for real and saves."].map(line => text(plain(line)))];
  const view = approvalView(said, text(plain("Reply yes to start all 2 runs.")), { from: 0, state: "superseded" }, undefined);
  assert.deepEqual(notes(view), ["Start Emergency Contact for 2 people with the browser visible and screenshots on. Skip OnBase filing."]);
});

it("asks in one sentence that counts the people, and says a dry run saves nothing", () => {
  assert.deepEqual(notes(shown(OPEN)), ["Start Emergency Contact for 2 people? Reply yes to save all 2."]);
  assert.deepEqual(notes(shown(OPEN, text(...DRY_START))), ["Start a dry run of Emergency Contact for 2 people? Saves nothing. Reply yes to save all 2."]);
});

it("keeps the approved table and links each row to its run", () => {
  const view = shown(answered([0, 1], true)), [table, ...more] = tables(view);
  assert.equal(table.title, "Started Emergency Contact");
  assert.deepEqual(table.names, ["Person", "Employee ID"]);
  assert.deepEqual(table.rows, [[[link(0)], [value("10101010")]], [[link(1)], [value("20202020")]]]);
  assert.deepEqual([more, view.linked], [[], true]);
});

function startedTitle(browser: string, screenshots: string) {
  const said = [text(bold("Start Emergency Contact")), LIST, text(plain(`Runs in a ${browser} browser, screenshots ${screenshots}.`))];
  const [table] = tables(approvalView(said, text(plain("Reply yes to save all 2.")), answered([0, 1], true), SESSIONS));
  return table.title;
}

it.each([
  ["visible", "off", "Started Emergency Contact with the browser visible and no screenshots"],
  ["visible", "on", "Started Emergency Contact with the browser visible and screenshots on"],
])("names a visible browser after the yes: %s browser, screenshots %s", (browser, screenshots, title) => {
  assert.equal(startedTitle(browser, screenshots), title);
});

it("does not name a hidden browser after the yes", () => {
  assert.equal(startedTitle("hidden", "on"), "Started Emergency Contact");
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
  const said = effects.flatMap((effect, index) => [text(bold(`Start Step ${String(index + 1)}`)), LIST, text(plain(index === 0 ? HIDDEN : VISIBLE)), text(plain(effect))]);
  const [ask, ...asked] = notes(approvalView(said, text(plain("Reply yes to approve these steps.")), OPEN, undefined));
  return { ask, asked };
};

it.each([
  { effects: [READS, READS], ask: "Reply yes to approve these steps and save nothing.", says: ["Saves nothing.", "Saves nothing."] },
  { effects: [DRY, DRY], ask: "Reply yes to approve these steps and save nothing.", says: ["Saves nothing.", "Saves nothing."] },
  { effects: [SAVES, SAVES], ask: "Reply yes to approve these steps and save.", says: ["Saves.", "Saves."] },
  { effects: [SAVES, READS], ask: "Reply yes to approve these steps and save.", says: ["Saves.", "Saves nothing."] },
  { effects: [DRY, SAVES], ask: "Reply yes to approve these steps and save.", says: ["Saves nothing.", "Saves."] },
  { effects: [READS, DRY], ask: "Reply yes to approve these steps and save nothing.", says: ["Saves nothing.", "Saves nothing."] },
  { effects: [READS, ACTS], ask: "Reply yes to approve these steps.", says: ["Saves nothing.", ACTS] },
  { effects: [SAVES, ACTS], ask: "Reply yes to approve these steps and save.", says: ["Saves.", ACTS] },
])("asks above the first step and says for each step whether it saves: $effects", ({ effects, ask, says }) => {
  assert.deepEqual(steps(...effects), { ask, asked: [`Start Step 1 for 2 people with the browser hidden and no screenshots? ${says[0]}`,
    `Start Step 2 for 2 people with the browser visible and screenshots on? ${says[1]}`] });
});

it.each([
  { effect: SAVES, request: "Reply yes to start these lookups, or tell me what to change.", said: "Saves. Reply yes to start." },
  { effect: READS, request: "Reply yes to save all 2, or tell me which to skip or change.", said: "Saves nothing. Reply yes to save all 2." },
  { effect: DRY, request: "Reply yes to file it, or tell me what to change.", said: "Saves nothing. Reply yes to file it." },
  { effect: SAVES, request: "Reply yes to start this and save nothing, or tell me what to change.", said: "Saves. Reply yes to start." },
])("says the served effect even when the request names another one: $request", ({ effect, request, said }) => {
  const view = approvalView([text(...START), LIST, text(plain(effect))], text(plain(request)), OPEN, undefined);
  assert.deepEqual(notes(view), [`Start Emergency Contact for 2 people? ${said}`]);
});

it("asks after the evidence when a proposal has no title", () => {
  const evidence: SaidPart = { kind: "bullets", items: [[plain("UCPath shows T01234567 saved 11/28.")]] };
  const view = approvalView([evidence], text(plain("Reply yes to answer ‘Saved in UCPath’.")), OPEN, undefined);
  assert.deepEqual(view.blocks, [evidence, text(plain("Reply yes to answer ‘Saved in UCPath’."))]);
});
