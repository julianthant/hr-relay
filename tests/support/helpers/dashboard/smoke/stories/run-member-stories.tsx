import type { ComponentProps, ReactNode } from "react";
import { logTimelineSample, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import type { UnconfirmedAnswer } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { LogNotices, LogsNotLoaded, RunActionControls, RunNotices, RunStatus, RunToolbar } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import type { Story } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";

const RUN_ID = "00000000-0000-4000-8000-000000000041";
const PARENT = queueParentFixture("00000000-0000-4000-8000-000000000001", { title: "Emergency Contact batch" });
const UNCONFIRMED: UnconfirmedAnswer = { replay: noop };
const MISSING = ["Decision details unavailable"];
const LONG_NAME = "Alexandria Montgomery-Rivera de la Cruz Hernandez";

type MemberNotices = ComponentProps<typeof RunNotices> & ComponentProps<typeof LogNotices> & Readonly<{ refreshFailed?: boolean }>;
type MemberRun = Readonly<{ name?: string; status?: "running" | "done"; refreshing?: boolean; workflowUnavailable?: true }>;

export function childRunActions(name: string): ReactNode {
  const running = queueStoryRow("running", 41);
  const pause = { key: "pause", kind: "command", command: "pause", expectedVersion: running.rowRevision,
    label: "Pause", intent: "neutral", icon: "pause", placement: ["footer"] };
  const row = queueStoryRow("running", 41, { logTitle: name, parent: queueParentFixture("00000000-0000-4000-8000-000000000001"),
    actions: [pause, ...running.actions] });
  return <RunActionControls selection={{ row, workflowLabel: "Emergency Contact" }} onAction={noop}
    retry={{ enabled: false, run: noop, onChild: undefined, onBatchMember: undefined }} />;
}

const member = (title: string, { unconfirmed, refreshFailed, ...notices }: MemberNotices,
  { name = "Alex Morgan", status = "running", refreshing = false, workflowUnavailable }: MemberRun = {}): Story => panel(title, {
  steps: separationLogs.slice(0, 6), timeline: logTimelineSample("reading"), name,
  status: <RunStatus row={queueStoryRow(status, 41, { dryRun: true, workflowUnavailable })} />,
  notices: <RunNotices {...notices} />, logNotices: <LogNotices unconfirmed={unconfirmed} />, cover: refreshFailed ? <LogsNotLoaded /> : undefined, refreshing,
  toolbar: <RunToolbar runId={RUN_ID} parentRun={PARENT} onOpenLinked={noop} />,
  headerActions: status === "done" ? undefined : childRunActions(name),
});

export const MEMBER = {
  loaded: member("A running child run", {}),
  refreshing: member("A running child run while its logs refresh", {}, { refreshing: true }),
  "refreshing-long-name": member("A running child run with a long name while its logs refresh", {}, { name: LONG_NAME, refreshing: true }),
  "refresh-failed": member("A running child run whose logs could not refresh", { refreshFailed: true }),
  "refresh-retrying": member("A running child run whose logs load again after a failed refresh", { refreshFailed: true }, { refreshing: true }),
  "refresh-failed-finished": member("A finished child run with a long name whose logs could not refresh", { refreshFailed: true },
    { name: LONG_NAME, status: "done" }),
  "workflow-unavailable": member("A finished child run with a long name whose workflow is unavailable", {},
    { name: LONG_NAME, status: "done", workflowUnavailable: true }),
  "evidence-missing": member("A running child run without its decision details", { evidence: MISSING }),
  unconfirmed: member("A running child run whose answer may not have arrived", { unconfirmed: UNCONFIRMED }),
  replaying: member("A running child run whose answer is being sent again", { unconfirmed: { replaying: true } }),
  "refresh-failed-unconfirmed": member("A running child run whose answer may not have arrived and whose logs could not refresh", { unconfirmed: UNCONFIRMED, refreshFailed: true }),
  "all-notices": member("A running child run with every notice, while its logs refresh", { unconfirmed: UNCONFIRMED, evidence: MISSING }, { refreshing: true }),
} satisfies Record<string, Story>;
