import "../../../../../../src/dashboard/surfaces/shell/assistant-panel.css";
import { AssistantReplyParts } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import type { ReplyProposal } from "../../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema, type AssistantInline, type AssistantPlanStepState } from "../../../../../../src/models/dashboard/assistant.js";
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

function scene(title: string, authored: readonly unknown[], chip?: unknown, { operator, proposal }: { operator?: string; proposal?: ReplyProposal } = {}): Story {
  const parts = AssistantReplyPartsSchema.parse(authored), sessions = chip === undefined ? undefined : new Map([[ID, AssistantSessionViewSchema.parse(chip)]]);
  return { title, ready: "#hub-panel-assistant", render: () => <StoryFrame>
    <div className="ml-auto flex min-h-0 w-[30rem] flex-1 flex-col">
      <section id="hub-panel-assistant" className="hub-assistant-panel" aria-label="Relay assistant"><div className="hub-panel-content"><div className="hub-thread-wrap"><div className="hub-transcript">
        {operator === undefined ? null : <div className="hub-message operator">{operator}</div>}
        <AssistantReplyParts parts={parts} proposal={proposal} sessions={sessions} onOpen={noop} onStop={noop} />
      </div></div></div></section>
    </div>
  </StoryFrame> };
}

const PLAN = {
  "a-bullets": scene("numbered bullets, one yes line", [
    say(bold("Separations dry run for 3 people, saves nothing. "), plain("Four steps:")),
    list([plain("1. Look up "), value("3"), plain(" people in UCPath")], [plain("2. Check the end date against the roster")], [plain("3. Fill the separation form")], [plain("4. Stop before the commit")]),
    say(plain("Reply yes to run all four, or tell me which to drop or change."))], undefined, { proposal: { from: 0, state: "open" } }),
};

const CHAIN = {
  "a-meta": scene("step 2 of 4 in the chip's meta", [say(plain("Running the plan.")), session("Separations dry run", "Step 2 of 4")],
    view("running", "Separations dry run", "Step 2 of 4")),
};

const STOPPED = {
  "a-chip-and-line": scene("failed chip, then one line on what is left", [
    session("Separations dry run", "Step 3 of 4"),
    say(FAILED, plain(": filling the separation form for "), link(WHO[1]), plain(". Steps 1 and 2 finished and saved nothing. Step 4 did not run. Want me to try step 3 again?"))],
    view("failed", "Separations dry run", "Step 3 of 4")),
};

const ordered = (first: AssistantPlanStepState, second: AssistantPlanStepState, third: AssistantPlanStepState) => ({ kind: "plan", steps: [
  { runs: [plain("Look up people")], state: first },
  { runs: [plain("Dry run Separations")], state: second },
  { runs: [plain("Look up people")], state: third },
] });
const dryRunMeta = "Step 2 of 3";
const ORDERED = {
  plan: scene("read completed and one dry run awaiting yes", [ordered("done", "waiting-for-yes", "pending"),
    say(plain("Reply yes to approve these steps."))], undefined, { proposal: { from: 0, state: "open" } }),
  progress: scene("the second step is running", [ordered("done", "running", "pending"), session("Dry run Separations", dryRunMeta)],
    view("running", "Dry run Separations", dryRunMeta), { operator: "yes" }),
  stopped: scene("the second step stopped and the third was skipped", [ordered("done", "failed", "skipped"),
    say(plain("Run failed."))]),
  failed: scene("the run of the second step has failed and the plan has not closed yet", [ordered("done", "running", "pending"), session("Dry run Separations", dryRunMeta)],
    view("failed", "Dry run Separations", dryRunMeta)),
  retry: scene("retry finishes the remaining lookup", [ordered("done", "done", "done"), say(plain("1 found."))], undefined, { operator: "retry" }),
};

const DEPENDENT = {
  "a-new-yes": scene("the finding, then its own yes line", [
    say(plain("Step 2 found "), value("2"), plain(" of 3 end dates that differ from the roster.")),
    list([link(WHO[0]), plain(" · roster "), { kind: "value", previous: "04/24/2031", value: "04/23/2031" }], [link(WHO[1]), plain(" · roster "), { kind: "value", previous: "05/01/2031", value: "04/30/2031" }]),
    say(plain("Step 3 fills the form with the roster dates. Reply yes to fill it for these 2, or tell me to skip one."))]),
};

const DUPLICATE = {
  "a-skipped-beside-rows": scene("the skipped row stays in the list", [
    say(bold("Person Lookup for 3 people, saves nothing.")), list([link(WHO[0]), plain(" · EID "), value("10101010")], [link(WHO[1]), plain(" · EID "), value("20202020")], [link(WHO[2]), plain(" · Skipped: already filed 11/24")]),
    say(plain("Reply yes to run the first 2. The third is skipped.")),
  ], undefined, { proposal: { from: 0, state: "open" } }),
};

const PREFLIGHT = {
  "a-in-place-of-yes": scene("the failed check where the yes line would be", [
    say(bold("Separations dry run for 3 people, saves nothing.")), list([link(WHO[0])], [link(WHO[1])], [link(WHO[2])]),
    say(FAILED, plain(": UCPath is not signed in, so nothing can run. Sign in from Sessions, then ask me again."))]),
};

function activity(title: string, surfaces: ReturnType<typeof queueStoryRow>[]): Story {
  return { title, render: () => <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column"><h1 className="sr-only">{QUEUE_STORY_WORKFLOW_LABEL} queue</h1>
      <QueuePanel surfaces={surfaces} outcomes={new Map()} panel={{ day: QUEUE_STORY_DAY, isToday: true, panelLabel: QUEUE_STORY_WORKFLOW_LABEL }}
        state={{ openWells: new Set(), nowIso: QUEUE_STORY_NOW, panelWorkflowId: "person-lookup" }} handlers={{ onSelect: noop }}
        actionsOf={surface => surface.actions} workflowLabelOf={() => QUEUE_STORY_WORKFLOW_LABEL} /></div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame> };
}
const ACTIVITY = {
  "read-only-session": activity("a read-only session", [queueStoryRow("done", 21, { title: "Sample, Avery", startedBy: { kind: "assistant", readOnly: true } })]),
};

export const ASSISTANT_PHASE_2_STORIES = defineSurface("assistant-phase-2", { plan: PLAN, chain: CHAIN, stopped: STOPPED, ordered: ORDERED, dependent: DEPENDENT, duplicate: DUPLICATE, preflight: PREFLIGHT, activity: ACTIVITY });
