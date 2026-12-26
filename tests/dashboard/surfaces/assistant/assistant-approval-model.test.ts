import assert from "node:assert/strict";
import { it } from "vitest";
import { approvalView } from "../../../../src/dashboard/surfaces/assistant/assistant-approval-model.js";
import { splitProposal, type ReplyProposal, type SaidPart } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { lineText } from "../../../../src/dashboard/surfaces/assistant/assistant-table-model.js";
import { AssistantSessionViewSchema, type AssistantInline, type AssistantProposalFact, type AssistantReplyPart } from "../../../../src/models/dashboard/assistant.js";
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
const LABEL = "Start Emergency Contact", REQUEST = text(plain("Reply yes to save all 2, or tell me which to skip or change."));
const DRY = plain("Dry run, saves nothing. ");
type StepText = { label?: string; dryRun?: boolean; facts?: AssistantProposalFact[] };
const step = (at: number, { label = LABEL, dryRun = false, facts }: StepText = {}) => ({ at, label, dryRun, ...(facts === undefined ? {} : { facts }) });
const draw = (parts: readonly AssistantReplyPart[], proposal: ReplyProposal, sessions: Parameters<typeof approvalView>[2] = undefined) =>
  approvalView(splitProposal(parts, proposal), proposal, sessions);
const shown = (proposal: ReplyProposal, list: SaidPart = LIST) => draw([text(bold(LABEL)), list, REQUEST], { ...proposal, plan: { steps: [step(0)] } }, SESSIONS);
const notes = ({ blocks }: ReturnType<typeof approvalView>) => blocks.map(block => {
  if (block.kind === "table") return `${block.table.title ?? ""} ${block.table.note ?? ""}`.trim();
  return block.kind === "text" ? lineText(block.runs) : "";
});
const facts = ({ blocks }: ReturnType<typeof approvalView>) => blocks.map(block => "facts" in block ? block.facts.map(({ label, value: said }) => `${label}: ${said}`) : []);
const tables = ({ blocks }: ReturnType<typeof approvalView>) => blocks.flatMap(block => block.kind === "table" ? [block.table] : []);

const BROWSER = "Runs in a hidden browser, screenshots off.", SAVES = "Runs for real and saves.", STOPS = "Stops before the commit: Clear Pending Terminations.";
const HIDDEN: AssistantProposalFact[] = [{ label: "Browser", value: "Hidden", line: BROWSER }, { label: "Screenshots", value: "Off", line: BROWSER }];
const REAL: AssistantProposalFact[] = [{ label: "Saves", value: "Yes", line: SAVES, saves: true }, ...HIDDEN];
const NOTHING: AssistantProposalFact[] = [{ label: "Saves", value: "Nothing", line: STOPS }, ...HIDDEN];
const VISIBLE = "Runs in a visible browser, screenshots on.";
const SHOWN: AssistantProposalFact[] = [REAL[0], { label: "Browser", value: "Visible", line: VISIBLE }, { label: "Screenshots", value: "On", line: VISIBLE }];
const PAUSES: AssistantProposalFact[] = [{ label: "Changes", value: "This run in the queue", line: "Changes only this run in the queue." }];
const lines = (...said: readonly string[]) => said.map(line => text(plain(line)));

it("asks only what starts and the yes, and serves every option as a value beside the table", () => {
  const real = draw([text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), REQUEST], { ...OPEN, plan: { steps: [step(0, { facts: REAL })], ask: "Reply yes to start and save." } });
  assert.deepEqual(notes(real), ["Start Emergency Contact for 2 people? Reply yes to start and save."]);
  assert.deepEqual(facts(real), [["Saves: Yes", "Browser: Hidden", "Screenshots: Off"]]);
  const dry = draw([text(DRY, bold(LABEL)), LIST, ...lines(BROWSER, STOPS), REQUEST], { ...OPEN, plan: { steps: [step(0, { dryRun: true, facts: NOTHING })], ask: "Reply yes to start." } });
  assert.deepEqual(notes(dry), ["Start a dry run of Emergency Contact for 2 people? Reply yes to start."]);
  assert.deepEqual(facts(dry), [["Saves: Nothing", "Browser: Hidden", "Screenshots: Off"]]);
});

it("keeps every sentence of an older proposal that was stored without values", () => {
  const view = draw([text(DRY, bold(LABEL)), LIST, ...lines(BROWSER, STOPS), REQUEST], { ...OPEN, plan: { steps: [step(0, { dryRun: true })] } });
  assert.deepEqual(notes(view), [`Start a dry run of Emergency Contact for 2 people? Saves nothing. ${BROWSER} ${STOPS} ${lineText(REQUEST.kind === "text" ? REQUEST.runs : [])}`]);
  assert.deepEqual(facts(view), [[]]);
});

it("keeps a sentence that no served value replaces", () => {
  const view = draw([text(bold(LABEL)), LIST, ...lines(BROWSER, "Skip OnBase filing.", SAVES), REQUEST], { ...OPEN, plan: { steps: [step(0, { facts: REAL })], ask: "Reply yes to start and save." } });
  assert.deepEqual(notes(view), ["Start Emergency Contact for 2 people? Skip OnBase filing. Reply yes to start and save."]);
});

it("asks once above a plan and shows for each step what it saves", () => {
  const parts = [text(DRY, bold(LABEL)), LIST, ...lines(BROWSER, STOPS), text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), ...lines("Reply yes to approve these steps.")];
  const view = draw(parts, { ...OPEN, plan: { steps: [step(0, { dryRun: true, facts: NOTHING }), step(4, { facts: REAL })], ask: "Reply yes to start and save." } });
  assert.deepEqual(notes(view), ["Start these 2 steps? Reply yes to start and save.", "1. Dry run of Emergency Contact for 2 people", "2. Emergency Contact for 2 people"]);
  assert.deepEqual(facts(view), [[], ["Saves: Nothing", "Browser: Hidden", "Screenshots: Off"], ["Saves: Yes", "Browser: Hidden", "Screenshots: Off"]]);
});

it("leaves a step that was skipped whole as it was written", () => {
  const skipped = [text(bold("Start Separations")), LIST, ...lines("Every row was skipped.")];
  const view = draw([text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), ...skipped, REQUEST], { ...OPEN, plan: { steps: [step(0, { facts: REAL })], ask: "Reply yes to start and save." } });
  assert.deepEqual(view.blocks.slice(-3), skipped);
  assert.equal(notes(view)[0], "Start Emergency Contact for 2 people? Reply yes to start and save.");
  assert.deepEqual(facts(view)[0], ["Saves: Yes", "Browser: Hidden", "Screenshots: Off"]);
  const first = draw([...skipped, text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), REQUEST], { ...OPEN, plan: { steps: [step(3, { facts: REAL })], ask: "Reply yes to start and save." } });
  assert.deepEqual(first.blocks.slice(0, 3), skipped);
  assert.equal(notes(first)[3], "Start Emergency Contact for 2 people? Reply yes to start and save.");
});

it("asks before the request when a plan of several steps was served without its own request", () => {
  const evidence = [[plain("UCPath shows T01234567 saved 11/28.")]], ask = "Reply yes to approve these steps and save.";
  const parts = [text(DRY, bold(LABEL)), LIST, ...lines(BROWSER, STOPS), text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), { kind: "bullets" as const, items: evidence }, ...lines(ask)];
  const mixed = draw(parts, { ...OPEN, plan: { steps: [step(0, { dryRun: true, facts: NOTHING }), step(4, { facts: REAL })] } });
  assert.deepEqual(mixed.blocks[0], { kind: "bullets", items: evidence });
  assert.deepEqual(notes(mixed), ["", `Start these steps? ${ask}`, "1. Dry run of Emergency Contact for 2 people", "2. Emergency Contact for 2 people"]);
  const older = draw([...parts.slice(0, 8), ...lines("Reply yes to approve these steps.")], { ...OPEN, plan: { steps: [step(0, { dryRun: true }), step(4)] } });
  assert.deepEqual(notes(older), ["Start these steps? Reply yes to approve these steps.", `1. Dry run of Emergency Contact for 2 people. Saves nothing. ${BROWSER} ${STOPS}`, `2. Emergency Contact for 2 people. ${BROWSER} ${SAVES}`]);
});

it.each([
  { name: "a rerun with a visible browser", label: "Rerun Emergency Contact", served: SHOWN, ask: "Reply yes to start and save.",
    asked: "Rerun Emergency Contact for 2 people? Reply yes to start and save.", closed: "Rerun Emergency Contact for 2 people", values: ["Saves: Yes", "Browser: Visible", "Screenshots: On"] },
  { name: "a pause", label: "Pause Emergency Contact", served: PAUSES, ask: "Reply yes to make this change.",
    asked: "Pause Emergency Contact? Reply yes to make this change.", closed: "Pause Emergency Contact", values: ["Changes: This run in the queue"] },
])("asks for $name, and keeps its values once it closed", ({ label, served, ask, asked, closed, values }) => {
  const parts = [text(bold(label)), LIST, ...lines(...new Set(served.map(({ line }) => line))), REQUEST], steps = [step(0, { label, facts: served })];
  const open = draw(parts, { ...OPEN, plan: { steps, ask } }), after = draw(parts, { from: 0, state: "superseded", plan: { steps } });
  assert.deepEqual([notes(open), facts(open)], [[asked], [values]]);
  assert.deepEqual([notes(after), facts(after)], [[closed], [values]]);
});

it("keeps every word of a request that has no title", () => {
  const saves = text(plain("Runs for real and saves.")), view = draw([saves, text(plain("Check 4 people? Reply yes to start."))], OPEN);
  assert.deepEqual(notes(view), ["Runs for real and saves. Check 4 people? Reply yes to start."]);
});

it("keeps the values of a closed proposal and asks for nothing", () => {
  const view = draw([text(bold(LABEL)), LIST, ...lines(BROWSER, SAVES), REQUEST], { from: 0, state: "superseded", plan: { steps: [step(0, { facts: REAL })] } });
  assert.deepEqual([notes(view), facts(view)], [["Start Emergency Contact for 2 people"], [["Saves: Yes", "Browser: Hidden", "Screenshots: Off"]]]);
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
  const view = shown(answered([0, 1], false), twice), [table, rest] = tables(view);
  assert.equal(table.title, "Started Emergency Contact for 2 of 3 people");
  assert.deepEqual(table.rows.map(([name]) => name), [[value("Sample, Avery")], [value("Sample, Avery")], [link(1)]]);
  assert.deepEqual(rest.rows, [[[link(0)]]]);
});

it("links no row when two runs carry its name", () => {
  const same = new Map([...SESSIONS].map(([runId, held]) => [runId, { ...held, label: PEOPLE[0] }]));
  const view = draw([text(bold(LABEL)), LIST, REQUEST], { ...answered([0, 1], false), plan: { steps: [step(0)] } }, same), [table, rest] = tables(view);
  assert.equal(table.title, "Started Emergency Contact for 1 of 2 people");
  assert.deepEqual(table.rows.map(([name]) => name), [[value("Sample, Avery")], [value("Vega, Morgan")]]);
  assert.equal(rest.rows.length, 2);
});

it("counts only the files that can start", () => {
  const files: SaidPart = { kind: "bullets", items: [[value("scan.pdf"), plain(" · 3 pages")],
    [value("long.pdf"), plain(" · 121 pages · Skipped: Over the 120-page limit. Split it and send again.")]] };
  const [open] = tables(shown(OPEN, files));
  assert.equal(open.title, "Start Emergency Contact for 1 file?");
  assert.deepEqual(open.rows[1], [[value("long.pdf")], [plain("121 pages")], [plain("Over the 120-page limit. Split it and send again.")]]);
  assert.equal(tables(shown(answered([0], true), files))[0].title, "Started Emergency Contact");
});

it("asks after the evidence when a proposal has no title", () => {
  const evidence: SaidPart = { kind: "bullets", items: [[plain("UCPath shows T01234567 saved 11/28.")]] };
  const view = draw([evidence, text(plain("Reply yes to answer ‘Saved in UCPath’."))], OPEN);
  assert.deepEqual(view.blocks, [evidence, text(plain("Reply yes to answer ‘Saved in UCPath’."))]);
});
