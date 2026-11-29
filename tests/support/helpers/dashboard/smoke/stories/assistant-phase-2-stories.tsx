/** Assistant phase 2 frames for the operator's pick: the numbered plan, a chain on the session chip, a stopped chain, a result-dependent step,
 * skipped duplicates, a failed pre-flight, and Activity rows. Two variants of each, in the shipped panel's 480px, dark theme.
 * Reply parts are mounted directly with the real chip; nothing here is wired to a served assistant. */
import "../../../../../../src/dashboard/surfaces/shell/assistant-panel.css";
import { AssistantReplyParts } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantInline } from "../../../../../../src/models/dashboard/assistant.js";
import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import { QUEUE_STORY_DAY, QUEUE_STORY_NOW, QUEUE_STORY_WORKFLOW_LABEL, queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
const ID = "00000000-0000-4000-8000-0000000000c1";
const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const value = (text: string): AssistantInline => ({ kind: "value", value: text });
const say = (...runs: AssistantInline[]) => ({ kind: "text", runs });
const list = (...items: AssistantInline[][]) => ({ kind: "bullets", items });
const link = (label: string): AssistantInline => ({ kind: "link", label, target: { kind: "queue", query: { q: label, scope: "all", facets: {} } } });
const FAILED: AssistantInline = { kind: "failure", code: "ASSISTANT_PROPOSAL_REFUSED", text: "Failed" };

const WHO = ["Sample, Avery", "Vega, Morgan", "Rivera, Alex"] as const;
const session = (label: string, meta: string) => ({ kind: "session", runId: ID, label, meta });
const view = (state: "running" | "failed" | "done", label: string, meta: string) => ({ runId: ID, rowRevision: 1, label, meta, state,
  stop: state === "running" ? { runId: ID, descriptor: { kind: "command", key: "cancel", command: "cancel", label: "Cancel", expectedVersion: 1, intent: "destructive", placement: ["footer"] } } : null });

function scene(title: string, authored: readonly unknown[], chip?: unknown): Story {
  const parts = AssistantReplyPartsSchema.parse(authored), sessions = chip === undefined ? undefined : new Map([[ID, AssistantSessionViewSchema.parse(chip)]]);
  return { title, ready: "#hub-panel-assistant", render: () => <StoryFrame>
    <div className="ml-auto flex min-h-0 w-[30rem] flex-1 flex-col">
      <section id="hub-panel-assistant" className="hub-assistant-panel" aria-label="Relay assistant"><div className="hub-panel-content"><div className="hub-thread-wrap"><div className="hub-transcript">
        <AssistantReplyParts parts={parts} sessions={sessions} onOpen={noop} onStop={noop} />
      </div></div></div></section>
    </div>
  </StoryFrame> };
}

// A: the steps are bullets that open with their number, one yes line closes the plan.
// B: each step is its own sentence, so a long step wraps under its number.
const PLAN = {
  "a-bullets": scene("A: numbered bullets, one yes line", [
    say(bold("Separations dry run for 3 people, saves nothing. "), plain("Four steps:")),
    list([plain("1. Look up "), value("3"), plain(" people in UCPath")], [plain("2. Check the end date against the roster")], [plain("3. Fill the separation form")], [plain("4. Stop before the commit")]),
    say(plain("Reply yes to run all four, or tell me which to drop or change."))]),
  "b-sentences": scene("B: one sentence per step", [
    say(bold("Separations dry run for 3 people, saves nothing.")),
    say(plain("1. Look up "), value("3"), plain(" people in UCPath.")), say(plain("2. Check the end date against the roster.")),
    say(plain("3. Fill the separation form.")), say(plain("4. Stop before the commit.")),
    say(plain("Reply yes to run all four, or tell me which to drop or change."))]),
};

// A: the chip carries the step in its meta line. B: the step leads the chip's label.
const CHAIN = {
  "a-meta": scene("A: step 2 of 4 in the chip's meta", [say(plain("Running the plan.")), session("Separations dry run", "Step 2 of 4 · Check the end date")],
    view("running", "Separations dry run", "Step 2 of 4 · Check the end date")),
  "b-label": scene("B: step 2 of 4 leads the chip's label", [say(plain("Running the plan.")), session("Step 2 of 4 · Check the end date", "Separations dry run")],
    view("running", "Step 2 of 4 · Check the end date", "Separations dry run")),
};

const STOPPED = {
  "a-chip-and-line": scene("A: failed chip, then one line on what is left", [
    session("Separations dry run", "Stopped at step 3 of 4"),
    say(FAILED, plain(": filling the separation form for "), link(WHO[1]), plain(". Steps 1 and 2 finished and saved nothing. Step 4 did not run. Want me to try step 3 again?"))],
    view("failed", "Separations dry run", "Stopped at step 3 of 4")),
  "b-line-first": scene("B: the line first, the chip under it", [
    say(FAILED, plain(" at step 3 of 4: the separation form for "), link(WHO[1]), plain(". Nothing was saved.")),
    session("Separations dry run", "Stopped at step 3 of 4"), say(plain("Tell me to retry step 3, or to stop here."))],
    view("failed", "Separations dry run", "Stopped at step 3 of 4")),
};

const DEPENDENT = {
  "a-new-yes": scene("A: the finding, then its own yes line", [
    say(plain("Step 2 found "), value("2"), plain(" of 3 end dates that differ from the roster.")),
    list([link(WHO[0]), plain(" · roster "), { kind: "value", previous: "04/24/2031", value: "04/23/2031" }], [link(WHO[1]), plain(" · roster "), { kind: "value", previous: "05/01/2031", value: "04/30/2031" }]),
    say(plain("Step 3 fills the form with the roster dates. Reply yes to fill it for these 2, or tell me to skip one."))]),
  "b-short": scene("B: one sentence, then the yes line", [
    say(plain("Step 3 depends on step 2: "), value("2"), plain(" end dates differ.")),
    say(link(WHO[0]), plain(" and "), link(WHO[1]), plain(" would take the roster date.")), say(plain("Reply yes to continue with these 2."))]),
};

const DUPLICATE = {
  "a-skipped-beside-rows": scene("A: the skipped row stays in the list", [
    say(bold("Person Lookup for 3 people, saves nothing.")), list([link(WHO[0]), plain(" · EID "), value("10101010")], [link(WHO[1]), plain(" · EID "), value("20202020")], [link(WHO[2]), plain(" · Skipped: already filed 11/24")]),
    say(plain("Reply yes to run the first 2. The third is skipped.")),
  ]),
  "b-skipped-line": scene("B: the skipped rows in their own line", [
    say(bold("Person Lookup for 2 people, saves nothing.")), list([link(WHO[0]), plain(" · EID "), value("10101010")], [link(WHO[1]), plain(" · EID "), value("20202020")]),
    say(plain("Skipped: "), link(WHO[2]), plain(", already filed 11/24.")), say(plain("Reply yes to run these 2."))]),
};

const PREFLIGHT = {
  "a-in-place-of-yes": scene("A: the failed check where the yes line would be", [
    say(bold("Separations dry run for 3 people, saves nothing.")), list([link(WHO[0])], [link(WHO[1])], [link(WHO[2])]),
    say(FAILED, plain(": UCPath is not signed in, so nothing can run. Sign in from Sessions, then ask me again."))]),
  "b-names-the-check": scene("B: the check named, then what to do", [
    say(FAILED, plain(": the pre-flight check for the Separations dry run.")), list([plain("UCPath is not signed in.")], [plain("Nothing was started.")]),
    say(plain("Sign in from Sessions, then ask me again."))]),
};

/** Activity rows beside a run the assistant started: the real queue row, whose label shows who started it. */
function activity(title: string, surfaces: ReturnType<typeof queueStoryRow>[]): Story {
  return { title, render: () => <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column"><h1 className="sr-only">{QUEUE_STORY_WORKFLOW_LABEL} queue</h1>
      <QueuePanel surfaces={surfaces} outcomes={new Map()} day={QUEUE_STORY_DAY} isToday panelLabel={QUEUE_STORY_WORKFLOW_LABEL}
        state={{ openWells: new Set(), nowIso: QUEUE_STORY_NOW, panelWorkflowId: "person-lookup" }} handlers={{ onSelect: noop }}
        actionsOf={surface => surface.actions} workflowLabelOf={() => QUEUE_STORY_WORKFLOW_LABEL} /></div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame> };
}
const ACTIVITY = {
  "read-only-session": activity("A: a read-only session", [queueStoryRow("done", 21, { title: "Sample, Avery", startedBy: { kind: "assistant", readOnly: true } })]),
  chain: activity("B: a chain, one row per step", [
    queueStoryRow("done", 22, { title: "Step 1 of 4 · Look up Sample, Avery", startedBy: { kind: "assistant", readOnly: true } }),
    queueStoryRow("running", 23, { title: "Step 2 of 4 · Check the end date", startedBy: { kind: "assistant", readOnly: false } })]),
};

export const ASSISTANT_PHASE_2_STORIES = defineSurface("assistant-phase-2", { plan: PLAN, chain: CHAIN, stopped: STOPPED, dependent: DEPENDENT, duplicate: DUPLICATE, preflight: PREFLIGHT, activity: ACTIVITY });
