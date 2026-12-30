import type { ReactNode } from "react";
import type { LinkedRunEntry } from "../../../../../../src/dashboard/surfaces/run-detail/linked-runs-model.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { RunActionControls } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import type { LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { OperatorLabelContext } from "../../../../../../src/dashboard/state/operator-label.js";
import { withInlineCaptures } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import type { Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

export const noop = () => undefined;
export const READY = "section[aria-label='Selected run logs']";
export const DECISION_READY = "[data-decision-state]";

export function childRunActions(name: string): ReactNode {
  const running = queueStoryRow("running", 41);
  const pause = { key: "pause", kind: "command", command: "pause", expectedVersion: running.rowRevision,
    label: "Pause", intent: "neutral", icon: "pause", placement: ["footer"] };
  const row = queueStoryRow("running", 41, { logTitle: name, parent: queueParentFixture("00000000-0000-4000-8000-000000000001"),
    actions: [pause, ...running.actions] });
  return <RunActionControls selection={{ row, workflowLabel: "Emergency Contact" }} onAction={noop}
    retry={{ enabled: false, run: noop, onChild: undefined, onBatchMember: undefined }} />;
}

interface PanelProps {
  steps: readonly LogStep[];
  timeline: readonly LogTimelineStage[];
  name?: string;
  status?: ReactNode;
  subtitle?: ReactNode;
  operator?: string;
  toolbar?: ReactNode;
  notices?: ReactNode;
  logNotices?: ReactNode;
  cover?: ReactNode;
  refreshing?: boolean;
  headerActions?: ReactNode;
  linkedRuns?: readonly LinkedRunEntry[];
  content?: ReactNode;
  trailingContent?: ReactNode;
  afterStep?: (id: string) => ReactNode;
  timeNote?: (id: string) => ReactNode;
  initialStepId?: string;
  rerun?: { label: string; run: () => void };
}

function PanelStory({
  steps, timeline, name = "Alex Morgan", operator, status, subtitle, toolbar, notices, logNotices, cover,
  refreshing, headerActions, linkedRuns, rerun, content, trailingContent, afterStep, timeNote, initialStepId,
}: PanelProps) {
  const logPanel = <LogPanel title={name} steps={withInlineCaptures(steps)} timeline={timeline} onDecision={noop} onCancelRun={saveWaits(steps) ? undefined : noop}
    header={{ status, subtitle, notices, refreshing, toolbar: <>{toolbar}{headerActions}</>, linkedRuns, rerun }}
    body={{ notices: logNotices, cover, content, trailingContent, afterStep, timeNote, initialStepId }} />;
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column" />
    <div className="dashboard-log-column">
      {operator === undefined ? logPanel : <OperatorLabelContext.Provider value={operator}>{logPanel}</OperatorLabelContext.Provider>}
    </div>
  </div></main></StoryFrame>;
}

export const panel = (title: string, props: PanelProps, ready = READY): Story => ({ title, ready, render: () => <PanelStory {...props} /> });
const saveWaits = (steps: readonly LogStep[]) => steps.some(({ entries }) => entries.some(entry => entry.kind === "decision" && entry.decision.state === "parked"));
