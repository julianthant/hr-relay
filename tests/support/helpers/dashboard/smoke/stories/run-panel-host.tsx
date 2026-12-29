import type { ReactNode } from "react";
import type { LinkedRunEntry } from "../../../../../../src/dashboard/surfaces/run-detail/linked-runs-model.js";
import { claimedLogView } from "../../../../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { RunActionControls } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import type { RunSummary } from "../../../../../../src/dashboard/surfaces/run-detail/data/run-data-model.js";
import { RunStateChips } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { OperatorLabelContext } from "../../../../../../src/dashboard/state/operator-label.js";
import { ROSTER_CONFLICT_RUN, ROSTER_SHARED_NUMBER_RUN } from "../../../../fixtures/dashboard/roster-conflict-run.js";
import { withInlineCaptures } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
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
  initialStepId?: string;
  summary?: RunSummary;
  logs?: boolean;
  rerun?: { label: string; run: () => void };
}

function openLogs(node: HTMLElement | null) {
  node?.querySelector<HTMLButtonElement>('button[aria-label="View logs"]')?.click();
}

function PanelStory({
  steps, timeline, name = "Alex Morgan", operator, status, subtitle, toolbar, notices, logNotices, cover,
  refreshing, headerActions, linkedRuns, rerun, content, trailingContent, afterStep, initialStepId, summary, logs = false,
}: PanelProps) {
  const live = timeline.some(stage => stage.state === "active" || stage.state === "cancelling");
  const logPanel = <LogPanel live={live} title={name} steps={withInlineCaptures(steps)} timeline={timeline} onDecision={noop} onCancelRun={saveWaits(steps) ? undefined : noop}
    header={{ status, subtitle, notices, refreshing, toolbar: <>{toolbar}{headerActions}</>, linkedRuns, rerun }}
    body={{ notices: logNotices, cover, content, trailingContent, afterStep, initialStepId, summary }} />;
  return <StoryFrame><main ref={logs ? openLogs : undefined} className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column" />
    <div className="dashboard-log-column">
      {operator === undefined ? logPanel : <OperatorLabelContext.Provider value={operator}>{logPanel}</OperatorLabelContext.Provider>}
    </div>
  </div></main></StoryFrame>;
}

export const dataPanel = (title: string, props: PanelProps): Story => ({ title, ready: "[aria-label='Run data']", render: () => <PanelStory {...props} /> });
export const panel = (title: string, props: PanelProps, ready = READY): Story => ({ title, ready, render: () => <PanelStory {...props} logs /> });
const saveWaits = (steps: readonly LogStep[]) => steps.some(({ entries }) => entries.some(entry => entry.kind === "decision" && entry.decision.state === "parked"));

export function duoPanel(timeline: readonly LogTimelineStage[], nowIso: string): Story {
  const since = "2026-01-01T09:31:00Z";
  const time = "09:31:00";
  const waiting = timeline.find(stage => stage.state === "pending");
  if (!waiting) throw new Error("The Duo story needs a pending step");
  const steps = [{ id: waiting.id, title: waiting.label, time, entries: [] }];
  const view = claimedLogView({ steps, timeline }, { time, duo: { system: "CRM", since, nowIso } });
  const row = queueStoryRow("running", 44, { operatorWait: { state: "present", kind: "duo", system: "crm", since } });
  return panel("A run waiting for the Duo sign-in", { ...view, status: <RunStateChips row={row} /> });
}

function rosterPanel(title: string, run: typeof ROSTER_CONFLICT_RUN): Story {
  const row = queueStoryRow("awaiting-approval", 45, { workflowId: "onboarding", title: run.name });
  return panel(title, { ...run, status: <RunStateChips row={row} /> }, DECISION_READY);
}

export const ROSTER_PICKS = {
  "roster-conflict": rosterPanel("An Onboarding run waiting on two roster rows that disagree", ROSTER_CONFLICT_RUN),
  "roster-shared-number": rosterPanel("An Onboarding run waiting on two roster rows with the same row number", ROSTER_SHARED_NUMBER_RUN),
} satisfies Record<string, Story>;
