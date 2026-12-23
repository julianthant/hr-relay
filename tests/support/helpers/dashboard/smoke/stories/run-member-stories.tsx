import type { ComponentProps } from "react";
import { Pause, Square } from "lucide-react";
import { logTimelineSample, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { LogHeaderButton } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-action-button.js";
import type { LogDecisionCommand } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RunMarks, RunNote, RunToolbar } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import { RunStateChips } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import type { Story } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";

const RUN_ID = "00000000-0000-4000-8000-000000000041";
const PARENT = queueParentFixture("00000000-0000-4000-8000-000000000001", { title: "Emergency Contact batch" });
const UNCONFIRMED: LogDecisionCommand = { state: "uncertain", feedback: "Not confirmed yet.", replay: noop };

const member = (title: string, marks: ComponentProps<typeof RunMarks>, command?: LogDecisionCommand): Story => panel(title, {
  steps: separationLogs.slice(0, 6), timeline: logTimelineSample("reading"), status: <RunStateChips row={queueStoryRow("running", 41, { dryRun: true })} />,
  marks: <RunMarks {...marks} />, note: <RunNote command={command} />,
  toolbar: <RunToolbar runId={RUN_ID} parentRun={PARENT} onOpenLinked={noop} />,
  headerActions: <><LogHeaderButton label="Pause Alex Morgan" icon={<Pause aria-hidden className="size-4" />} onClick={noop} />
    <LogHeaderButton label="Stop Alex Morgan" icon={<Square aria-hidden className="size-4" />} onClick={noop} /></>,
});

export const MEMBER = {
  loaded: member("A running child run", { state: "loaded", evidence: [] }),
  refreshing: member("A running child run while its logs refresh", { state: "loading", evidence: [] }),
  "refresh-failed": member("A running child run whose logs could not refresh", { state: "failed", evidence: [] }),
  "evidence-missing": member("A running child run without its screenshots", { state: "loaded", evidence: ["Captures unavailable"] }),
  "answer-unseen": member("A running child run with an unconfirmed answer out of view", { state: "failed", evidence: ["Captures unavailable"], answerUnseen: true }),
  unconfirmed: member("A running child run whose answer may not have arrived", { state: "failed", evidence: ["Captures unavailable"] }, UNCONFIRMED),
} satisfies Record<string, Story>;
