import type { LogEntry, LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { pauseTimeline, type LogTimelineStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { RunStateChips } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { logTimelineSample, passedApprovalTimeline, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import type { Story } from "../story-catalogue.js";
import { panel } from "./run-panel-host.js";

const reading = logTimelineSample("reading");
const passedApprovalSteps = passedApprovalTimeline.flatMap(({ stepId, time, label, system, substeps }): LogStep[] => {
  if (stepId === undefined || time === undefined) return [];
  const entries = substeps.flatMap((step): LogEntry[] => {
    if (step.state === "completed") return [{ kind: "note", id: step.id, time, message: `${step.label} · Done`, state: "done" }];
    return step.state === "active" ? [{ kind: "note", id: step.id, time, message: `${step.label} · Running`, state: "active" }] : [];
  });
  return [{ id: stepId, time, title: label, ...(system === undefined ? {} : { system }), entries }];
});
const waitingTimeline = passedApprovalTimeline.map((stage, index): LogTimelineStage =>
  index < 4 ? stage : { id: stage.id, label: stage.label, state: index === 4 ? "waiting" : "pending", substeps: [] });
const stageNames = ["Kuali extraction", "Identity check", "Kronos timecard", "Identity approval", "Pending terminations", "UCPath transaction", "Kuali finalization"];
export const TIMELINE = {
  "seven-steps": panel("Seven steps including two identity stages", { steps: [], timeline: stageNames.map(label => ({ id: label, label, state: "pending", substeps: [] })) }),
  "hover-card": panel("A running step with substeps, and a step with none", { steps: separationLogs.slice(0, 6), timeline: reading.map((stage, index) => index === 4 ? { ...stage, substeps: [] } : stage) }),
  "passed-approval": panel("A Separations run past an approval with a missing record", {
    steps: passedApprovalSteps, timeline: passedApprovalTimeline, initialStepId: "ucpath-transaction", status: <RunStateChips row={queueStoryRow("running", 42, { workflowId: "separations" })} />,
  }),
  "passed-approval-waiting": panel("A Separations run waiting in a step with a long name", { steps: passedApprovalSteps.slice(0, 4), timeline: waitingTimeline }),
  "passed-approval-paused": panel("A paused Separations run past an approval with a missing record", {
    steps: passedApprovalSteps, timeline: pauseTimeline(passedApprovalTimeline, "paused"), initialStepId: "ucpath-transaction",
  }),
} satisfies Record<"hover-card" | "seven-steps" | "passed-approval" | "passed-approval-waiting" | "passed-approval-paused", Story>;
