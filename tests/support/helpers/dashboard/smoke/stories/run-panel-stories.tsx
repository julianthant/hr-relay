import type { Page } from "@playwright/test";
import { ArrowLeft, Pause, Square } from "lucide-react";
import type { z } from "zod";
import { WriteStateSchema } from "../../../../../../src/models/trust/failure.js";
import { projectFailureDisplay } from "../../../../../../src/models/dashboard/failure-display.js";
import type { RunDecisionType } from "../../../../../../src/models/dashboard/run-decision.js";
import { QueueMemberTargetSchema, type QueueStatusSchema } from "../../../../../../src/models/dashboard/projection.js";
import { ERROR_CATALOG } from "../../../../../../src/models/failures/error-catalog.js";
import { ErrorCodeSchema, IsoInstantSchema, StableRecordIdSchema } from "../../../../../../src/rules/identity/ids.js";
import { useState } from "react";
import { LogActionButton, LogHeaderButton } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-action-button.js";
import { RunStateChips, StartedByLine } from "../../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { LogFeedPadding, LogSkeleton } from "../../../../../../src/dashboard/surfaces/shared/loading/loading.js";
import { FullDryRunPreview } from "../../../../../../src/dashboard/surfaces/run-detail/logs/full-dry-run-preview.js";
import type { DryRunPreviewStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/dry-run-preview-model.js";
import { LogNotices, LogsNotLoaded, RunNotices } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-parts.js";
import type { AnsweredKind, LogDecision } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import type { LogDecisionCommand, LogEntry, LogScreenshot, LogStep } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { claimedLogView } from "../../../../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { pauseTimeline, runStatusTimeline } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { RecordReview, ReviewNotice, RunReview } from "../../../../../../src/dashboard/surfaces/run-detail/review/review.js";
import type { RecordReviewProps } from "../../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { createDashboardClient } from "../../../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { ReviewDialog } from "../../../../../../src/dashboard/surfaces/run-detail/review/review-dialog.js";
import { logTimelineSample, separationLogs } from "../../../../fixtures/dashboard/log-preview/log-fixture.js";
import { ocrReviewPageFixture } from "../../../../fixtures/dashboard/ocr-review.js";
import { RunDetailWireSchema } from "../../../../../../src/models/dashboard/run-detail.js";
import { queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import {
  COMPARISONS, HIRE_REVIEW, LONG_PICK, ONE_PICK, REVIEW_CARDS, INTERRUPTED_STEPS, RUN_DECISIONS, captureImage, captureOf, captureStep, decisionSteps, exampleDecision, exampleScenario,
} from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { DECISION_READY, duoPanel, noop, panel, READY, rosterPanel } from "./run-panel-host.js";
import { FOUND } from "./run-found-stories.js";
import { MEMBER } from "./run-member-stories.js";
import { StoryFrame } from "./story-frame.js";
type QueueStatus = z.infer<typeof QueueStatusSchema>;
type WriteState = z.infer<typeof WriteStateSchema>;
type NoteTone = NonNullable<Extract<LogEntry, { kind: "note" }>["tone"]> | "plain";
type CaptureKind = NonNullable<LogScreenshot["kind"]> | "plain";
type PauseState = "paused" | "pause-pending";
type FailureCase = "SUBJECT_MISMATCH" | "EMPLOYMENT_RECORD_MISMATCH" | "PROTECTED_SUBJECT_DISPLAY_REFUSED" | "DOCUMENT_READ_TIMEOUT" | "other";
type CaptureProblem = "load-error" | "dimension-mismatch" | "unavailable";
type LogsResource = "loading" | "refreshing" | "refresh-failed" | "refresh-failed-empty" | "answer-unclear" | "captures-missing" | "answers-withheld" | "not-starting" | "load-failed" | "unavailable" | "empty" | "needs-duo" | "claimed";
type DryRunState = DryRunPreviewStage["state"];
const reading = logTimelineSample("reading"), readingSteps = separationLogs.slice(0, 6);
const exampleStory = (title: string, id: string): Story => {
  const { steps, timeline } = exampleScenario(id);
  return panel(title, { steps, timeline, initialStepId: steps.at(-1)?.id }, DECISION_READY);
};
const decisionStory = (title: string, value: LogDecision, timeline = logTimelineSample("waiting")): Story =>
  panel(title, { steps: decisionSteps("run-decision-entry", value), timeline, initialStepId: "run-decision" }, DECISION_READY);
const header = (status: QueueStatus, n: number): Story => panel(`Header of a ${status} run`, { steps: readingSteps, timeline: reading,
  status: <RunStateChips row={queueStoryRow(status, 30 + n, status === "cancelled" ? { cancelledBy: "operator" } : {})} /> });
const HEADER = {
  queued: header("queued", 0), running: header("running", 1), cancelling: header("cancelling", 2), blocked: header("blocked", 3),
  "awaiting-approval": header("awaiting-approval", 4), done: header("done", 5), failed: header("failed", 6), cancelled: header("cancelled", 7), partial: header("partial", 8),
  interrupted: header("interrupted", 9),
} satisfies Record<QueueStatus, Story>;
const headerRun = (title: string, play: (page: Page) => Promise<void>, ready: string): Story => ({
  ...panel(title, { steps: readingSteps, timeline: reading, status: <RunStateChips row={queueStoryRow("done", 40)} />, rerun: { label: "Rerun", run: noop } }), play, ready });
const search = (text?: string) => async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Search logs" }).click();
  if (text !== undefined) await page.getByRole("searchbox", { name: "Search logs" }).fill(text);
};
const LOG_HEADER = {
  default: panel("The run header: status, search and the menu", { steps: readingSteps, timeline: reading, status: <RunStateChips row={queueStoryRow("done", 40)} />, rerun: { label: "Rerun", run: noop } }),
  "search-matches": headerRun("Search with matches", search("employment"), "text=/\\d+ of \\d+/"),
  "search-none": headerRun("Search with no matches", search("badge"), "text=\"No matches\""),
  "search-child": { ...panel("Search on a running dry-run child run", { steps: readingSteps, timeline: reading, status: <RunStateChips row={queueStoryRow("running", 41, { dryRun: true })} />,
    toolbar: <LogActionButton variant="ghost" label="Back to Emergency Contact batch" aria-label="Back to Emergency Contact batch" className="max-w-48" icon={<ArrowLeft aria-hidden className="size-4 shrink-0" />} text={<span className="min-w-0 truncate">Emergency Contact batch</span>} />,
    headerActions: <><LogHeaderButton label="Pause Alex Morgan" icon={<Pause aria-hidden className="size-4" />} onClick={noop} /><LogHeaderButton label="Stop Alex Morgan" icon={<Square aria-hidden className="size-4" />} onClick={noop} /></>,
    linkedRuns: [{ relation: "Parent", name: "Emergency Contact batch", workflow: "Emergency Contact", status: "Running", target: QueueMemberTargetSchema.parse({ section: "logs", runId: "00000000-0000-4000-8000-000000000001", partitionDay: "2026-08-03", workflowId: "emergency-contact", label: "Emergency Contact", panelKind: "run", status: "running" }) }] }),
    play: search("employment"), ready: "text=/\\d+ of \\d+/" },
  "assistant-started": panel("The run header of a run the assistant started", { steps: readingSteps, timeline: reading,
    status: <RunStateChips row={queueStoryRow("done", 42, { startedBy: { kind: "assistant", readOnly: true } })} />,
    subtitle: <StartedByLine surface={{ startedBy: { kind: "assistant", readOnly: true } }} className="mt-0.5 block" />, rerun: { label: "Rerun", run: noop } }),
  "assistant-started-long": { ...panel("The run header of an assistant-started dry run for an operator with a long name", { steps: readingSteps, timeline: reading,
    status: <RunStateChips row={queueStoryRow("running", 43, { dryRun: true, resolvedInstances: [{ system: "ucpath", instance: "test" }], startedBy: { kind: "assistant", readOnly: true } })} />,
    subtitle: <StartedByLine surface={{ startedBy: { kind: "assistant", readOnly: true } }} className="mt-0.5 block" />,
    toolbar: <LogActionButton variant="ghost" label="Back to Emergency Contact batch" aria-label="Back to Emergency Contact batch" className="max-w-48" icon={<ArrowLeft aria-hidden className="size-4 shrink-0" />} text={<span className="min-w-0 truncate">Emergency Contact batch</span>} />,
    headerActions: <><LogHeaderButton label="Pause Alex Morgan" icon={<Pause aria-hidden className="size-4" />} onClick={noop} /><LogHeaderButton label="Stop Alex Morgan" icon={<Square aria-hidden className="size-4" />} onClick={noop} /></>,
    rerun: { label: "Rerun", run: noop }, operator: "Alexandria Montgomery-Rivera of the Office of Academic Personnel Operations" }) },
  "menu-open": headerRun("The ⋯ menu open", async page => { await page.getByRole("button", { name: "More actions" }).press("Enter"); }, "[role='menu']"),
} satisfies Record<string, Story>;
const PAUSE = {
  "pause-pending": panel("A run asked to pause at the next step", { steps: readingSteps, timeline: pauseTimeline(reading, "pause-pending") }),
  paused: panel("A paused run", { steps: readingSteps, timeline: pauseTimeline(reading, "paused") }),
} satisfies Record<PauseState, Story>;
const DECISION: Record<RunDecisionType, Story> = {
  "identity-mismatch": exampleStory("One matching person, awaiting approval", "review-identity"),
  "pick-row": decisionStory("Pick a workbook row", RUN_DECISIONS["pick-row"]),
  "review-before-write": panel("Review before the write", {
    steps: decisionSteps("run-decision-entry", RUN_DECISIONS["review-before-write"]), timeline: logTimelineSample("waiting"),
  }, DECISION_READY),
  "write-parked": exampleStory("A write that may not have saved", "parked"),
  "write-unknown": exampleStory("A Kuali save that did not confirm", "parked-kuali"),
  "read-back-failed": exampleStory("A saved write that could not be read back", "parked-read-back"),
  "failed-retryable": exampleStory("A step failed before any write", "failure-no-write"),
  "failed-after-write": exampleStory("A step failed after a write", "failure-committed"),
  "member-failed": decisionStory("A group member failed", RUN_DECISIONS["member-failed"]),
  "correct-value": exampleStory("A value to correct and retry", "employee-not-found"),
  "workbook-row": decisionStory("Pick the row to write", RUN_DECISIONS["workbook-row"]),
  "sign-in": decisionStory("The worker browser signed out", RUN_DECISIONS["sign-in"]),
  paused: decisionStory("A paused run offers Resume", RUN_DECISIONS.paused),
  stalled: panel("An interrupted run", { steps: INTERRUPTED_STEPS, timeline: runStatusTimeline(reading, "interrupted", undefined), status: <RunStateChips row={queueStoryRow("interrupted", 39)} />,
    rerun: { label: "Rerun", run: noop } }),
  refused: decisionStory("A command the server refused", RUN_DECISIONS.refused),
  cancelling: decisionStory("A run being cancelled", RUN_DECISIONS.cancelling),
};
const PICK = {
  "long-values": decisionStory("Several people with long names to pick from", LONG_PICK), "one-candidate": decisionStory("One person to pick", ONE_PICK),
  "roster-conflict": rosterPanel("An Onboarding run waiting on two roster rows that disagree"),
  "hire-review": decisionStory("Unconfirmed matches to pick from before a hire", HIRE_REVIEW),
} satisfies Record<string, Story>;
const COMPARE = {
  "long-values": decisionStory("A match with long and empty values", COMPARISONS["long-values"]),
  "one-row": decisionStory("A match with one value to compare", COMPARISONS["one-row"]),
  "ten-rows": decisionStory("A match with ten values to compare", COMPARISONS["ten-rows"]),
  "spreadsheet-one-field": decisionStory("One value that differs from the spreadsheet", COMPARISONS["spreadsheet-one-field"]),
  "spreadsheet-several-fields": decisionStory("Several values that differ from the spreadsheet", COMPARISONS["spreadsheet-several-fields"]),
  "spreadsheet-two-worksheets": decisionStory("Values that differ in two worksheet rows", COMPARISONS["spreadsheet-two-worksheets"]),
} satisfies Record<keyof typeof COMPARISONS, Story>;
const CARD: Record<LogDecision["state"], Story> = {
  parked: exampleStory("A write waiting on the operator", "parked"),
  failed: exampleStory("A failed step", "failure-no-write"),
  review: exampleStory("A match to review", "review-identity"),
  held: exampleStory("A decision currently unavailable", "review-held"),
  unconfirmed: exampleStory("A continuation whose answer is uncertain", "transport-unknown"),
  loading: { ...exampleStory("A card still loading", "loading"), slowFetch: { region: READY } },
  recorded: exampleStory("A recorded capture", "screenshot-fields"),
  resolved: exampleStory("A resolved card", "write-absent"),
};
const answered = (optionId: string, label: string): LogDecision => ({ ...exampleDecision("review-identity"),
  answered: { optionId, label, at: IsoInstantSchema.parse("2026-08-03T16:41:05.000Z"), actor: { kind: "person", name: "Alex Rivera" } } });
const ANSWERED = {
  done: decisionStory("An approved match", answered("approve", "Approve match")),
  retry: decisionStory("A step sent to retry", answered("retry", "Retry step")),
  rejected: decisionStory("A rejected match", answered("reject", "Reject match")),
  cancelled: decisionStory("A cancelled run", answered("cancel-run", "Cancel run")),
} satisfies Record<AnsweredKind, Story>;
const commandStory = (title: string, command: LogDecisionCommand): Story => panel(title, { timeline: logTimelineSample("waiting"), initialStepId: "run-decision",
  steps: decisionSteps("run-decision-entry", RUN_DECISIONS["identity-mismatch"]).map(step => ({ ...step, entries: step.entries.map(entry =>
    entry.kind === "decision" ? { ...entry, command } : entry) })) }, DECISION_READY);
const COMMAND = {
  pending: commandStory("An answer being sent", { state: "pending" }),
  refused: commandStory("A refused answer", { state: "refused", feedback: "This answer was refused. The run no longer waits for it." }),
  settled: commandStory("A check that found a state it could not tie to the attempt", { state: "settled", feedback: ERROR_CATALOG.PARKED_CHECK_OCCURRENCE_UNPROVED.text }),
} satisfies Record<LogDecisionCommand["state"], Story>;
const writeStory = (state: WriteState, id: string): Story => {
  const { steps, timeline } = exampleScenario(id);
  return panel(`A failure while the write is ${state}`, { steps, timeline }, DECISION_READY);
};
const WRITE = {
  "not-attempted": writeStory("not-attempted", "failure-no-write"), prepared: writeStory("prepared", "failure-prepared"),
  attempting: writeStory("attempting", "failure-attempting"), committed: writeStory("committed", "failure-committed"),
  verified: writeStory("verified", "failure-verified"), unknown: writeStory("unknown", "failure-unknown"),
} satisfies Record<WriteState, Story>;
const failureCard = (code: string): LogDecision => {
  const display = projectFailureDisplay({ code: ErrorCodeSchema.parse(code) });
  return { title: display.title, state: "failed", message: display.observation, footer: "Alex Morgan · DEMO-1042", served: RUN_DECISIONS["member-failed"].served };
};
const FAILURE = {
  SUBJECT_MISMATCH: decisionStory("Employee identity mismatch", failureCard("SUBJECT_MISMATCH"), logTimelineSample("failed")),
  EMPLOYMENT_RECORD_MISMATCH: decisionStory("Employment record mismatch", failureCard("EMPLOYMENT_RECORD_MISMATCH"), logTimelineSample("failed")),
  PROTECTED_SUBJECT_DISPLAY_REFUSED: decisionStory("Protected subject display refused", failureCard("PROTECTED_SUBJECT_DISPLAY_REFUSED"), logTimelineSample("failed")),
  DOCUMENT_READ_TIMEOUT: decisionStory("Document read interrupted", failureCard("DOCUMENT_READ_TIMEOUT"), logTimelineSample("failed")),
  other: decisionStory("A step stopped unexpectedly", failureCard("UNEXPECTED_PAGE_STATE"), logTimelineSample("failed")),
} satisfies Record<FailureCase, Story>;
const shot = (kind: CaptureKind) => captureOf(kind === "plain" ? undefined : kind, `${kind} capture`, kind === "form" ? 700 : 300);
const captureStory = (kind: CaptureKind): Story => panel(`A ${kind} capture`, { steps: [captureStep(shot(kind))], timeline: reading }, "figure.log-capture");
const CAPTURE = {
  fields: captureStory("fields"), form: captureStory("form"), browser: captureStory("browser"), person: captureStory("person"), plain: captureStory("plain"),
} satisfies Record<CaptureKind, Story>;
const CAPTURE_PROBLEM = {
  "load-error": panel("A screenshot that fails to load", { steps: [captureStep(captureOf("browser", "Broken capture", 300, "data:image/png;base64,AAAA"))], timeline: reading }, "[role='alert']"),
  "dimension-mismatch": panel("A screenshot whose size differs from the record", { steps: [captureStep(captureOf("browser", "Wrong size", 300, captureImage(850, 420, "Wrong size")))], timeline: reading }, "[role='alert']"),
  unavailable: exampleStory("A capture the run could not take", "screenshot-unavailable"),
} satisfies Record<CaptureProblem, Story>;
const entryStep = (entry: LogEntry): LogStep => ({ id: "entry", time: "09:31:00", title: "Find the Kuali action", system: "Kuali", entries: [entry] });
const noteStory = (tone: NoteTone): Story => panel(`A ${tone} note`, { steps: [entryStep({ id: "note", kind: "note", time: "09:31:03", message: "Matching action found.", ...(tone === "plain" ? {} : { tone }) })], timeline: reading });
const NOTE = { info: noteStory("info"), danger: noteStory("danger"), positive: noteStory("positive"), plain: noteStory("plain") } satisfies Record<NoteTone, Story>;
const ENTRY = {
  fields: panel("Fields the run read and filled", { steps: separationLogs.slice(0, 1), timeline: reading }),
  click: panel("A click the run made", { steps: [entryStep({ id: "click", kind: "click", time: "09:31:03", label: "Go" })], timeline: reading }),
  note: NOTE.info,
  decision: DECISION["failed-retryable"],
} satisfies Record<LogEntry["kind"], Story>;
const LOGS = {
  loading: { ...panel("Logs still loading", { steps: [], timeline: [], content: <LogFeedPadding><LogSkeleton /></LogFeedPadding> }), slowFetch: { region: READY } },
  refreshing: panel("Logs refreshing", { steps: readingSteps, timeline: reading, refreshing: true }),
  "refresh-failed": panel("Logs that could not refresh", { steps: readingSteps, timeline: reading, cover: <LogsNotLoaded /> }),
  "refresh-failed-empty": panel("Logs that could not refresh in a run with no steps", { steps: [], timeline: [], cover: <LogsNotLoaded /> }),
  "captures-missing": panel("Logs whose screenshots could not be read", { timeline: reading, initialStepId: "entry",
    steps: [...readingSteps, entryStep({ id: "note", kind: "note", time: "09:31:03", message: "Screenshot unavailable." })] }),
  "answers-withheld": decisionStory("A review whose screenshots could not be read",
    { ...exampleDecision("review-identity"), served: undefined, screenshots: undefined, unavailableCapture: "Screenshot unavailable." }),
  "not-starting": panel("A run that cannot start", { steps: separationLogs, timeline: logTimelineSample("empty"), notices: <RunNotices setupProblem="Add your UCPath sign-in in Settings." /> }),
  "answer-unclear": panel("Logs of a run whose answer may not have arrived", { timeline: logTimelineSample("waiting"), initialStepId: "run-decision",
    steps: decisionSteps("run-decision-entry", RUN_DECISIONS["identity-mismatch"]),
    logNotices: <LogNotices unconfirmed={{ replay: noop }} /> }, DECISION_READY),
  "load-failed": panel("Logs that could not load", { steps: [], timeline: [], content: <LogsNotLoaded /> }),
  unavailable: panel("Logs for a step that is gone", { steps: [], timeline: [], content: <LogsNotLoaded sentence="This run or step no longer exists." /> }),
  empty: panel("A run that has logged nothing yet", { steps: [], timeline: logTimelineSample("empty") }),
  "needs-duo": duoPanel(logTimelineSample("empty"), "2026-01-01T09:42:39Z"),
  claimed: panel("A claimed run before its first step logs", claimedLogView({ steps: [], timeline: logTimelineSample("empty") }, { time: "09:31:00" })),
} satisfies Record<LogsResource, Story>;
const preview = (state: DryRunState): Story => {
  const stages: DryRunPreviewStage[] = [
    { id: "read", label: "Read the request", state: "exercised", detail: "Request read" },
    { id: "write", label: "File the termination", state, detail: state === "not-clicked" ? "Submit not clicked" : state === "skipped" ? "Not needed" : state === "unavailable" ? "Not exercised" : state === "done" ? "Already in UCPath; the form was not staged." : "Filled" },
  ];
  const trailingContent = <div className="mt-4 min-w-0 p-4"><FullDryRunPreview stages={stages} facts={[{ label: "Read the request", value: "Morgan, Alex", sample: true }]} /></div>;
  return panel(`A dry-run plan with a ${state} step`, { steps: [], timeline: [], trailingContent }, "section[aria-label='Full dry-run preview'], [role='region'][aria-label='Full dry-run preview']");
};
const DRY_RUN = { exercised: preview("exercised"), "not-clicked": preview("not-clicked"), done: preview("done"), unavailable: preview("unavailable"), skipped: preview("skipped") } satisfies Record<DryRunState, Story>;
const conflict = "Record 1: Make Reviewed contact address match the address under Emergency Information or Employee.";
const reviewStory = (title: string, cards: RecordReviewProps["cards"],
  { approvalError, notice, check, stale, loading, settled = false }: {
    approvalError?: string; notice?: string; check?: boolean; stale?: boolean; loading?: boolean; settled?: boolean } = {}): Story => {
  function ReviewExample() {
    const [feedback, setFeedback] = useState(notice);
    const recover = () => setFeedback(undefined);
    const shown = notice && !feedback && !check ? REVIEW_CARDS["employee-address"] : cards;
    return <StoryFrame><ReviewDialog open onOpenChange={noop} subject="Emergency Contact">
      <ReviewNotice state={stale && feedback ? "failed" : loading ? "loading" : "loaded"} feedback={feedback}
        {...(check ? { check: recover } : { reload: recover })} />
      <RecordReview runId="run-1" subject="Alex Morgan" cards={shown.map(card => ({ ...card, selectionHeld: Boolean(feedback) }))} readOnly={settled}
        discarded={false} disabled={Boolean(check && feedback)} actionsDisabled={Boolean(feedback)}
        approval={{ selectedCount: shown.filter(card => card.approvalError === undefined).length, error: approvalError }}
        actions={{ onEditField: noop, onCommit: noop, onChange: noop, ...(!settled && { onApprove: noop, onDiscard: noop }) }} />
    </ReviewDialog></StoryFrame>;
  }
  return { title, ready: "section[aria-label='OCR records']", render: () => <ReviewExample /> };
};
const REVIEW = {
  "employee-address": reviewStory("A contact using the employee address", REVIEW_CARDS["employee-address"]),
  "separate-address": reviewStory("A contact with a separate address", REVIEW_CARDS["separate-address"]),
  "address-conflict": reviewStory("A contact address that disagrees with the form", REVIEW_CARDS["address-conflict"]),
  "address-repair": reviewStory("A contact address repair waiting for a mode", REVIEW_CARDS["address-repair"], { notice: "Record 1: Select the contact address mode." }),
  ready: reviewStory("Records ready to approve", REVIEW_CARDS.ready),
  unconfirmed: reviewStory("A record whose person is not confirmed", REVIEW_CARDS.unconfirmed, { approvalError: "Resolve the selected records before approval." }),
  "needs-review": reviewStory("A record with a field that needs review", REVIEW_CARDS["needs-review"], { approvalError: "Resolve the selected records before approval." }),
  several: reviewStory("Several records with one that needs review", REVIEW_CARDS.several, { approvalError: "Resolve the selected records before approval." }),
  "no-page": reviewStory("A record without a source page", REVIEW_CARDS["no-page"]),
  approved: reviewStory("Records already approved", REVIEW_CARDS.approved, { settled: true }),
  empty: reviewStory("A review with no records", REVIEW_CARDS.empty),
} satisfies Record<keyof typeof REVIEW_CARDS, Story>;
const editedCards = REVIEW_CARDS.ready.map(card => ({ ...card, original: card.record,
  record: { ...card.record, fields: card.record.fields.map(field => field.kind === "relationship" ? { ...field, value: "Sibling" } : field) },
}));
const REVIEW_NOTICE = {
  "field-menu": { ...REVIEW.ready, play: async page => { await page.getByRole("combobox", { name: "Relationship" }).press("Enter"); } },
  second: reviewStory("The second of two matching conflicts", REVIEW_CARDS["address-conflict"].flatMap(card => [
    card, { ...card, record: { ...card.record, id: "second" } } ]), { notice: conflict.replace("Record 1", "Record 2") }),
  "conflict-stale": reviewStory("Address conflict after a failed refresh", REVIEW_CARDS["address-conflict"], { notice: conflict, stale: true }),
  conflict: reviewStory("Address conflict", REVIEW_CARDS["address-conflict"], { notice: conflict }),
  refreshing: reviewStory("Address conflict during refresh", REVIEW_CARDS["address-conflict"], { notice: conflict, loading: true }),
  unlisted: reviewStory("A new conflict absent from the saved record", REVIEW_CARDS["separate-address"], { notice: conflict, loading: true }),
  fullscreen: { ...reviewStory("Source page at full size", REVIEW_CARDS.ready), play: page => page.getByRole("button", { name: "Full screen", exact: true }).click() },
  "refresh-failed": reviewStory("A failed refresh with a draft awaiting confirmation", editedCards, { notice: "Not confirmed yet.", check: true, stale: true }),
  "check-result": reviewStory("Review waiting for confirmation", editedCards, { notice: "Not confirmed yet.", check: true }),
  loading: { title: "Reading records", slowFetch: { region: '[role="dialog"]' },
    render: () => <StoryFrame><ReviewDialog open onOpenChange={noop} subject="Emergency Contact"><LogSkeleton /></ReviewDialog></StoryFrame> },
  unavailable: {
    title: "Review records that could not be read", ready: '[role="alert"]',
    render: () => <StoryFrame><DashboardClientProvider client={createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: () => Promise.reject(new Error("offline")) })}>
      <ReviewDialog open onOpenChange={noop} subject="Emergency Contact"><RunReview selection={{ row: queueStoryRow("done", 50), workflowLabel: "Emergency Contact" }} /></ReviewDialog>
    </DashboardClientProvider></StoryFrame>,
    expects: [{ pattern: /offline|Failed to fetch|relay\.story\.test/u, reason: "the story's client fails every read on purpose" }],
  },
  "record-unavailable": {
    title: "A review that no longer holds the opened record", ready: 'text="Record unavailable in this review"',
    render: () => {
      const selection = { row: queueStoryRow("running", 50, { workflowId: "ocr", parent: null, panelKind: "review", availableSections: ["logs", "review"] }), workflowLabel: "OCR" };
      const detail = RunDetailWireSchema.parse({ runId: selection.row.runId, rowRevision: selection.row.rowRevision, panelKind: "review",
        header: { runId: selection.row.runId, workflowId: "ocr", traceId: selection.row.traceId, title: selection.row.title, status: selection.row.status, attempt: selection.row.attempt },
        timeline: { steps: [], events: [] }, gate: { state: "absent", reason: "No gate" }, outcome: { state: "absent", reason: "Running" },
        context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, availableSections: ["logs", "review"] });
      const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: async input => Response.json(
        String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(selection.row.runId) } : detail) });
      return <StoryFrame><DashboardClientProvider client={client}>
        <ReviewDialog open onOpenChange={noop} subject="Emergency Contact"><RunReview selection={selection} focus={{ runId: selection.row.runId, recordId: StableRecordIdSchema.parse(`${"a".repeat(64)}#emergency-contact#9`) }} /></ReviewDialog>
      </DashboardClientProvider></StoryFrame>;
    },
  },
} satisfies Record<"field-menu" | "second" | "conflict-stale" | "conflict" | "refreshing" | "unlisted" | "fullscreen" | "refresh-failed" | "check-result" | "loading" | "unavailable"
  | "record-unavailable", Story>;
const stageNames = ["Kuali extraction", "Identity check", "Kronos timecard", "Identity approval", "Pending terminations", "UCPath transaction", "Kuali finalization"];
const TIMELINE = {
  "seven-steps": panel("Seven steps including two identity stages", { steps: [], timeline: stageNames.map(label => ({ id: label, label, state: "pending", substeps: [] })) }),
  "long-duo": duoPanel(stageNames.map((label, i) => ({ id: label, label, state: i === 6 ? "pending" : "completed", durationLabel: i < 6 ? "14s" : undefined, substeps: [] })), "2026-01-06T12:42:00Z"),
  "hover-card": panel("A running step with substeps, and a step with none", { steps: readingSteps, timeline: reading.map((stage, index) => index === 4 ? { ...stage, substeps: [] } : stage) }),
} satisfies Record<"hover-card" | "seven-steps" | "long-duo", Story>;
export const RUN_PANEL_STORIES = defineSurface("run-panel", {
  timeline: TIMELINE, header: HEADER, "log-header": LOG_HEADER, pause: PAUSE, logs: LOGS, decision: DECISION, pick: PICK, found: FOUND, compare: COMPARE, card: CARD,
  command: COMMAND, member: MEMBER, answered: ANSWERED, write: WRITE, failure: FAILURE, capture: CAPTURE, "capture-problem": CAPTURE_PROBLEM,
  entry: ENTRY, note: NOTE, "dry-run": DRY_RUN, review: REVIEW, "review-notice": REVIEW_NOTICE,
});
