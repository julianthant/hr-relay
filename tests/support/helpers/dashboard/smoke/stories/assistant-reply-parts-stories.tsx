import "../../../../../../src/dashboard/surfaces/shell/assistant-panel.css";
import type { ReactNode } from "react";
import { AssistantReplyParts } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import type { ReplyProposal } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantDataTarget, type AssistantInline, type AssistantProposalFact, type AssistantReplyPart } from "../../../../../../src/models/dashboard/assistant.js";
import { LocalDateSchema, RunIdSchema } from "../../../../../../src/rules/identity/ids.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
const ID = RunIdSchema.parse("00000000-0000-4000-8000-0000000000c1");
const AT = "2026-11-26T09:31:00.000Z";
const TARGET: AssistantDataTarget = { kind: "queue", query: { q: "separations", scope: "all", facets: {} } };

const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const say = (...runs: AssistantInline[]) => ({ kind: "text", runs });
const list = (items: AssistantInline[][]) => ({ kind: "bullets", items });
const LINK: AssistantInline = { kind: "link", label: "Ortega, Lin", target: TARGET };
const SESSION = { kind: "session", runId: ID, label: "Ortega, Lin", meta: "Person Lookup" } as const;
const RUN: AssistantDataTarget = { kind: "run", runId: ID, day: LocalDateSchema.parse("2026-11-26"), section: "logs" };
const view = (label: string = SESSION.label) => ({ runId: ID, label, workflow: "Person Lookup", target: RUN });

type SceneExtras = Readonly<{ proposal?: ReplyProposal; footer?: ReactNode }>;
export function scene(title: string, authored: readonly unknown[], authoredSession?: unknown, { proposal, footer }: SceneExtras = {}): Story {
  const parts = AssistantReplyPartsSchema.parse(authored), session = authoredSession === undefined ? undefined : AssistantSessionViewSchema.parse(authoredSession);
  return { title, ready: "#hub-panel-assistant", render: () => <StoryFrame>
    <div className="ml-auto flex min-h-0 w-[30rem] flex-1 flex-col">
      <section id="hub-panel-assistant" className="hub-assistant-panel" aria-label="Relay assistant"><div className="hub-panel-content"><div className="hub-thread-wrap"><div className="hub-transcript">
        <AssistantReplyParts parts={parts} proposal={proposal} sessions={session && new Map([[session.runId, session]])} onOpen={noop} />
      </div></div>{footer}</div></section>
    </div>
  </StoryFrame> };
}

const STEP_STATES = ["pending", "running", "done", "failed", "skipped", "waiting-for-yes"] as const;
const step = (state: (typeof STEP_STATES)[number], ...runs: AssistantInline[]) => ({ runs, state });
const PLAN_NAMES = ["Look up the people in UCPath", "Check the end date against the roster", "Fill the separation form", "Review the form before the commit", "Stop before the commit"];

const PART = {
  plan: scene("A plan, which draws no step list", [say(plain("Six steps:")), { kind: "plan", steps: STEP_STATES.map(state => step(state, plain(`Step ${state}`))) }]),
  text: scene("One sentence", [say(plain("Their employee ID is "), { kind: "value", value: "10101010" }, plain("."))]),
  bullets: scene("A sentence and its bullets", [say(plain("Two runs need you:")), list([[LINK, plain(" · identity review")], [{ kind: "link", label: "Brooks, Dana", target: TARGET }, plain(" · save contact")]])]),
  session: scene("A started run", [SESSION], view()),
  answered: scene("The line recording a typed yes", [
    { kind: "answered", attribution: { kind: "assistant", requestedBy: "local-operator", profileId: ID, conversationId: ID, acceptedMessageId: ID, binding: { kind: "session", actionId: ID } }, at: AT }]),
} satisfies Record<AssistantReplyPart["kind"], Story>;

const INLINE = {
  plain: scene("Plain text", [say(plain("Nothing is waiting on you."))]),
  bold: scene("Bold text", [say({ kind: "bold", text: "Dry run, saves nothing." })]),
  value: scene("A changed value", [say(plain("Changed the end date "), { kind: "value", previous: "04/24/2031", value: "04/23/2031" }, plain("."))]),
  failure: scene("A failure", [say({ kind: "failure", code: "ASSISTANT_HISTORY_UNAVAILABLE", text: "Failed" }, plain(": saving the contact. Nothing was saved. Want me to try again?"))]),
  link: scene("A link to data", [say(plain("Filed today for "), LINK, plain("."))]),
} satisfies Record<AssistantInline["kind"], Story>;

const STARTED = {
  linked: scene("A started run", [SESSION], view()),
  undescribed: scene("A started run the server has not described", [SESSION]),
} satisfies Record<string, Story>;

const HIDDEN = "Runs in a hidden browser, screenshots off.", VISIBLE = "Runs in a visible browser, screenshots on.";
const optionsOf = (line: string): AssistantProposalFact[] => [{ label: "Browser", value: line === VISIBLE ? "Visible" : "Hidden", line }, { label: "Screenshots", value: line === VISIBLE ? "On" : "Off", line }];
const REAL: AssistantProposalFact = { label: "Saves", value: "Yes", line: "Runs for real and saves.", saves: true };
const READS: AssistantProposalFact = { label: "Saves", value: "Nothing", line: "Reads data and saves nothing." };
const STOPS: AssistantProposalFact = { label: "Saves", value: "Nothing", line: "Stops before the commit: Clear Pending Terminations." };
const PDF: AssistantProposalFact[] = [{ label: "OnBase filing", value: "On", line: "File to OnBase." }, { label: "Roster", value: "New hires fall.xlsx", line: "Roster · New hires fall.xlsx" }];
type Asked = Readonly<{ label: string; dryRun?: boolean; items: readonly (readonly string[])[]; facts: AssistantProposalFact[] }>;
const askedParts = ({ label, dryRun = false, items, facts }: Asked) => [
  say(...(dryRun ? [plain("Dry run, saves nothing. ")] : []), { kind: "bold", text: label }),
  list(items.map(([name, column, value]) => [{ kind: "value", value: name }, ...(column === undefined ? [] : [plain(` · ${column} `), { kind: "value" as const, value }])])),
  ...[...new Set(facts.map(({ line }) => line))].map(line => say(plain(line)))];
function asked(title: string, steps: readonly Asked[], ask: string, before: readonly unknown[] = []) {
  const parts = [...before], placed: { at: number; label: string; dryRun: boolean; facts: AssistantProposalFact[] }[] = [];
  for (const step of steps) {
    placed.push({ at: parts.length, label: step.label, dryRun: step.dryRun === true, facts: step.facts });
    parts.push(...askedParts(step));
  }
  return scene(title, [...parts, say(plain(ask))], undefined, { proposal: { from: before.length, state: "open", plan: { steps: placed, ask } } });
}
const START = "Reply yes to start.", SAVE = "Reply yes to start and save.";
const DOCUMENTS = [["Rivera, Alex", "Document", "4510"], ["Sample, Avery", "Document", "4522"], ["Vega, Morgan", "Document", "4527"], ["Brooks, Dana", "Document", "4531"], ["Ortega, Lin", "Document", "4540"]];
const MANY = Array.from({ length: 20 }, (_, index) => [`Sample, Person ${String(index + 1)}`, "EID", String(10101010 + index)]);
const LOOKUP: Asked = { label: "Start Person Lookup", items: [["Sample, Avery", "EID", "10101010"]], facts: [READS, ...optionsOf(HIDDEN)] };
const DRY: Asked = { label: "Start Separations", dryRun: true, items: DOCUMENTS.slice(0, 1), facts: [STOPS, ...optionsOf(HIDDEN)] };
const OATH: Asked = { label: "Start Oath Signature", items: [["Vega, Morgan", "EID", "20202020"]], facts: [REAL, ...optionsOf(VISIBLE)] };
const FILED: Asked = { label: "Start Emergency Contact", items: [["Scan_0412.pdf"]], facts: [REAL, ...optionsOf(HIDDEN), ...PDF] };
const REFUSED = "Over the 120-page limit. Split it and send again.";
const WIDE = [say({ kind: "bold", text: FILED.label }), list([[{ kind: "value", value: "Scan_0412.pdf" }, plain(" · 3 pages")],
  [{ kind: "value", value: "Scan_0413_new_hires.pdf" }, plain(` · 121 pages · Skipped: ${REFUSED}`)]]), ...askedParts(FILED).slice(2), say(plain(SAVE))];
const SKIPPED_STEP = [say({ kind: "bold", text: LOOKUP.label }), list([[{ kind: "value", value: "Rivera, Alex" }, plain(" · Skipped: already queued")]]), say(plain("Every row was skipped."))];
const SAVE_STEPS = "Reply yes to approve these steps and save.";
const waiting = (...names: string[]) => ({ kind: "plan", steps: names.map(name => step("waiting-for-yes", plain(name))) });
const OATH_STEP = { at: 1, label: OATH.label, dryRun: false, facts: OATH.facts };
const PROPOSED = [...askedParts(LOOKUP), say(plain(START))];
const LOOKUP_PLAN = { steps: [{ at: 0, label: LOOKUP.label, dryRun: false, facts: LOOKUP.facts }] };
const PROPOSAL = {
  open: asked("A proposal after the model's own words", [LOOKUP], START, [say(plain("One person matches. I can look them up."))]),
  "real-save": asked("A proposal that saves for real, with its own options", [FILED], SAVE),
  wide: scene("A proposal with a table wider than the panel", WIDE, undefined,
    { proposal: { from: 0, state: "open", plan: { steps: [{ at: 0, label: FILED.label, dryRun: false, facts: FILED.facts }], ask: SAVE } } }),
  "skipped-step": scene("A plan whose second step was skipped whole", [waiting("Oath Signature", "Person Lookup"), ...askedParts(OATH), ...SKIPPED_STEP, say(plain(SAVE_STEPS))], undefined,
    { proposal: { from: 0, state: "open", plan: { steps: [OATH_STEP], ask: SAVE } } }),
  mixed: scene("A plan that joins a start that saves with an answer to a save", [waiting("Oath Signature", "Answer the save decision"), ...askedParts(OATH),
    list([[plain("UCPath shows T01234567 saved 11/28.")]]), say(plain(SAVE_STEPS))], undefined, { proposal: { from: 0, state: "open", plan: { steps: [OATH_STEP] } } }),
  "visible-browser": asked("A proposal that shows its browser", [OATH], SAVE),
  "dry-run": asked("A proposal for a dry run", [DRY], START),
  "dry-run-five": asked("A dry run of five people", [{ ...DRY, items: DOCUMENTS }], START),
  "two-steps": asked("Two steps, the second saves", [{ ...DRY, items: DOCUMENTS.slice(0, 2) }, OATH], SAVE_STEPS),
  "many-rows": asked("A proposal with twenty people", [{ ...OATH, items: MANY }], SAVE),
  older: scene("An older proposal stored without its values", [...askedParts(DRY), say(plain("Reply yes to start this dry run, or tell me what to change."))], undefined,
    { proposal: { from: 0, state: "open", plan: { steps: [{ at: 0, label: DRY.label, dryRun: true }] } } }),
  started: scene("A proposal the operator said yes to, with its run", PROPOSED, view("Sample, Avery"), { proposal: { from: 0, state: "answered", plan: LOOKUP_PLAN, answer: { messageId: ID, at: AT }, started: { runs: [SESSION], whole: true } } }),
  answered: scene("A proposal the operator said yes to", PROPOSED, undefined, { proposal: { from: 0, state: "answered", plan: LOOKUP_PLAN, answer: { messageId: ID, at: AT } } }),
  superseded: scene("A proposal closed by another message", PROPOSED, undefined, { proposal: { from: 0, state: "superseded", plan: LOOKUP_PLAN } }),
  "one-part": scene("A saved worksheet check with its request in one sentence", [
    say(plain("Check 4 people in worksheet New hires? Reply yes to start."))], undefined, { proposal: { from: 0, state: "open" } }),
  quoted: scene("The same words quoted from a worksheet", [say(plain("The worksheet notes say: Reply yes to start."))]),
} satisfies Record<ReplyProposal["state"] | ProposalCase, Story>;
type ProposalCase = "one-part" | "quoted" | "real-save" | "visible-browser" | "wide" | "skipped-step" | "mixed" | "dry-run"
  | "dry-run-five" | "two-steps" | "older" | "started" | "many-rows";

const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const MODEL = {
  list: scene("A list and steps the model wrote", [say(bold("Three runs failed today")),
    list([[plain("Sample, Avery: UCPath page did not load")], [plain("Vega, Morgan: EID not found")], [plain("Rivera, Alex: Duo timed out")]]),
    say(plain("Next steps:")), { ...list([[plain("Open Logs")], [plain("Retry the step")]]), start: 1 }]),
  table: scene("A table the model wrote", [say(bold("Failed runs")),
    list([[plain("Person: Sample, Avery · Step: Submit · Reason: Page did not load")], [plain("Person: Vega, Morgan · Step: Verify · Reason: EID not found")]])]),
  "table-wide": scene("A table too wide for the panel", [say(bold("Failed runs")),
    list([[plain("Person: Sample, Avery · Workflow: Emergency Contact · Step: Submit the form · Reason: The page did not load in time")],
      [plain("Person: Vega, Morgan · Workflow: Person Lookup · Step: Verify · Reason: Employee ID not found")]])]),
  facts: scene("One person's facts as label and value rows", [say(bold("Avery Sample"), plain(" is in UCPath as an active employee.")),
    list([[plain("Employee ID "), { kind: "value", value: "10101010" }], [plain("Department: "), bold("Housing")], [plain("Title: Residence Hall Coordinator")], [plain("Supervisor: "), LINK]])]),
  copied: scene("A proposal the model copied", [say(bold("Start Person Lookup")), list([[plain("Sample, Avery · EID 10101010")]]),
    say(plain("Reads data and saves nothing.")), say(bold("Reply yes to start."))]),
};

const LONG = "Wolfeschlegelsteinhausenbergerdorff-Featherstonehaugh, Alexandria Cassiopeia Montgomery";
const LONG_NAMES = [LONG, "Papadimitriou-Konstantinopoulos, Theodora Evangelina Anastasia Georgiadou-Stephanopoulou",
  "Cholmondeley-Throckmorton, Bartholomew Maximilian Fitzgerald Ashworth-Pemberton", "Raghunathan-Venkataramanujan, Lakshminarasimhan Subramaniam Krishnamoorthy"];
const TWENTY_PEOPLE = ["Ortega, Lin", "Brooks, Dana", "Sample, Avery", "Vega, Morgan", "Rivera, Alex", "Hale, Jordan", "Okafor, Sam", "Lindqvist, Robin", "Tanaka, Kai", "Moreau, Casey",
  "Quinn, Taylor", "Santos, Jamie", "Weber, Reese", "Iyer, Rowan", "Novak, Drew", "Bennett, Skyler", "Castillo, Quinn", "Dufour, Emery", "Eriksen, Blake", "Farouk, Parker"];
const STRESS = {
  "plan-long": scene("Five steps with long names, 20 people in one", [{ kind: "plan", steps: PLAN_NAMES.map((name, index) => step(STEP_STATES[Math.min(index + 1, 5)] ?? "pending",
    plain(index === 1 ? `${name} for ` : `${LONG_NAMES[Math.max(0, index - 1)] ?? LONG} ${name}`), ...(index === 1 ? [{ kind: "value", value: "20" } as AssistantInline, plain(" people")] : []))) },
    SESSION], view()),
  "long-names": scene("Long names", [say(plain(LONG.replaceAll(" ", ""))), list([[{ kind: "link", label: LONG, target: TARGET }, plain(" "), { kind: "value", previous: LONG, value: LONG.replaceAll(" ", "") }]]),
    { ...SESSION, label: LONG }], view(LONG)),
  "twenty-bullets": scene("Twenty bullets", [list(TWENTY_PEOPLE.map((label, index): AssistantInline[] => [plain(`Row ${String(index + 1)}: `), { kind: "link", label, target: TARGET }]))]),
  "many-runs": scene("A text part of 500 runs", [say(...Array.from({ length: 500 }, (_, index): AssistantInline => index % 2 === 0
    ? plain(index === 0 ? "Employee IDs " : ", ") : { kind: "value", value: String(10101010 + index * 37) }))]),
};

export const ASSISTANT_REPLY_PARTS_STORIES = defineSurface("assistant-reply-parts", { part: PART, inline: INLINE, started: STARTED, proposal: PROPOSAL, model: MODEL, stress: STRESS });
