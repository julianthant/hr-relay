import { useState, type ComponentProps } from "react";
import { Pause, Square } from "lucide-react";
import { logTimelineSample, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { LogHeaderButton } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-action-button.js";
import type { LogStep, UnconfirmedAnswer } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { LogNotices, LogsNotLoaded, RunNotices, RunToolbar } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { RunStateChips } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { captureOf, captureStep } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import type { Story } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";

const RUN_ID = "00000000-0000-4000-8000-000000000041";
const PARENT = queueParentFixture("00000000-0000-4000-8000-000000000001", { title: "Emergency Contact batch" });
const UNCONFIRMED: UnconfirmedAnswer = { replay: noop };
const MISSING = ["Decision details unavailable"];

type MemberNotices = ComponentProps<typeof RunNotices> & ComponentProps<typeof LogNotices> & Readonly<{ refreshFailed?: boolean }>;
type MemberRun = Readonly<{ name?: string; status?: "running" | "done"; refreshing?: boolean }>;

const member = (title: string, { unconfirmed, refreshFailed, ...notices }: MemberNotices, { name = "Alex Morgan", status = "running", refreshing = false }: MemberRun = {}): Story => panel(title, {
  steps: separationLogs.slice(0, 6), timeline: logTimelineSample("reading"), name, status: <RunStateChips row={queueStoryRow(status, 41, { dryRun: true })} />,
  notices: <RunNotices {...notices} />, logNotices: <LogNotices unconfirmed={unconfirmed} />, cover: refreshFailed ? <LogsNotLoaded /> : undefined, refreshing,
  toolbar: <RunToolbar runId={RUN_ID} parentRun={PARENT} onOpenLinked={noop} />,
  headerActions: status === "done" ? undefined : <><LogHeaderButton label={`Pause ${name}`} icon={<Pause aria-hidden className="size-4" />} onClick={noop} />
    <LogHeaderButton label={`Stop ${name}`} icon={<Square aria-hidden className="size-4" />} onClick={noop} /></>,
});

function ReplayNotice() {
  const [replaying, replay] = useState(false);
  return <LogNotices unconfirmed={{ replaying, replay: () => replay(true) }} />;
}

const buildLongRun = () => Array.from({ length: 241 }, (_, index) => {
  const id = String(index);
  const title = `Read record ${index + 1}`;
  const time = `09:0${Math.floor(index / 60)}:01`;
  const entries = index % 120 === 0
    ? captureStep({ ...captureOf("browser", title), time }).entries.map(entry => ({ ...entry, id }))
    : [{ id, kind: "note" as const, time, message: "Record read" }];
  return { id, title, time, entries };
});

function longRunStories() {
  let full: readonly LogStep[] | undefined;
  let before: readonly LogStep[] | undefined;
  let after: readonly LogStep[] | undefined;
  const longRun = () => full ??= buildLongRun();
  return {
    "before-append": panel("Two hundred steps", { get steps() { return before ??= longRun().slice(0, 200); }, timeline: [] }),
    "after-append": panel("One more step", { get steps() { return after ??= longRun().slice(0, 201); }, timeline: [] }),
    "long-run": panel("Screenshots far apart in a long run", { get steps() { return longRun(); },
      timeline: [{ id: "middle", label: "Middle", state: "completed", stepId: "119", substeps: [] }] }),
  };
}

export const MEMBER = {
  ...longRunStories(),
  "replay-focus": panel("Sending an answer again by keyboard", { steps: separationLogs.slice(0, 6), timeline: logTimelineSample("reading"), logNotices: <ReplayNotice /> }),
  loaded: member("A running child run", {}),
  refreshing: member("A running child run while its logs refresh", {}, { refreshing: true }),
  "refresh-failed": member("A running child run whose logs could not refresh", { refreshFailed: true }),
  "refresh-retrying": member("A running child run whose logs load again after a failed refresh", { refreshFailed: true }, { refreshing: true }),
  "refresh-failed-finished": member("A finished child run with a long name whose logs could not refresh", { refreshFailed: true },
    { name: "Alexandria Montgomery-Rivera de la Cruz Hernandez", status: "done" }),
  "evidence-missing": member("A running child run without its decision details", { evidence: MISSING }),
  unconfirmed: member("A running child run whose answer may not have arrived", { unconfirmed: UNCONFIRMED }),
  replaying: member("A running child run whose answer is being sent again", { unconfirmed: { replaying: true } }),
  "refresh-failed-unconfirmed": member("A running child run whose answer may not have arrived and whose logs could not refresh", { unconfirmed: UNCONFIRMED, refreshFailed: true }),
  "all-notices": member("A running child run with every notice, while its logs refresh", { unconfirmed: UNCONFIRMED, evidence: MISSING }, { refreshing: true }),
} satisfies Record<string, Story>;
