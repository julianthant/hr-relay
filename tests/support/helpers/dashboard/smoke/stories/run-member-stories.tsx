import type { ComponentProps } from "react";
import { Pause, Square } from "lucide-react";
import { logTimelineSample, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { LogHeaderButton } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-action-button.js";
import type { LogDecisionCommand } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RunNotices, RunToolbar } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { RunStateChips } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import type { Story } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";

const RUN_ID = "00000000-0000-4000-8000-000000000041";
const PARENT = queueParentFixture("00000000-0000-4000-8000-000000000001", { title: "Emergency Contact batch" });
const UNCONFIRMED: LogDecisionCommand = { state: "uncertain", feedback: "Not confirmed yet.", replay: noop };

const member = (title: string, notices: ComponentProps<typeof RunNotices>, refreshing = false): Story => panel(title, {
  steps: separationLogs.slice(0, 6), timeline: logTimelineSample("reading"), status: <RunStateChips row={queueStoryRow("running", 41, { dryRun: true })} />,
  notices: <RunNotices {...notices} />, refreshing,
  toolbar: <RunToolbar runId={RUN_ID} parentRun={PARENT} onOpenLinked={noop} />,
  headerActions: <><LogHeaderButton label="Pause Alex Morgan" icon={<Pause aria-hidden className="size-4" />} onClick={noop} />
    <LogHeaderButton label="Stop Alex Morgan" icon={<Square aria-hidden className="size-4" />} onClick={noop} /></>,
});

const MISSING = ["Decision details unavailable"];

export const MEMBER = {
  loaded: member("A running child run", {}),
  refreshing: member("A running child run while its logs refresh", {}, true),
  "refresh-failed": member("A running child run whose logs could not refresh", { refreshFailed: true }),
  "evidence-missing": member("A running child run without its decision details", { evidence: MISSING }),
  "answer-in-view": member("A running child run whose unconfirmed answer is back in view", { answerMark: "in-view" }),
  "answer-out-of-view": member("A running child run with an unconfirmed answer out of view", { answerMark: "out-of-view" }),
  "all-notices": member("A running child run with every notice, while its logs refresh", { refreshFailed: true, evidence: MISSING, answerMark: "out-of-view" }, true),
  unconfirmed: member("A running child run whose answer may not have arrived", { refreshFailed: true, evidence: MISSING, command: UNCONFIRMED }),
} satisfies Record<string, Story>;
