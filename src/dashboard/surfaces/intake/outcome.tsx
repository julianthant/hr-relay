import { Play } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { Button, Checkbox, DialogFooter } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { formatDayTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { plural } from "../shared/status/format.js";
import { holdStatusFocus, INTAKE_STATUS_COPY, intakeProblemView, intakeStatusAnnouncement, type CommandProblem } from "./intake-model.js";
import { INTAKE_REVIEW_COPY, intakeReadinessBlockers, rejectionReviewLabel, startRunsLabel, type RejectionReviewEligibility } from "./intake-review-model.js";
import type { IntakeStep } from "./intake-stage-model.js";

type Recovery = Readonly<{ busy: boolean; waiting: boolean; onCheck: (() => void) | undefined; onReload: () => void }>;

function awaitsAnswer(problem: CommandProblem | null): boolean {
  return problem !== null && (problem.kind === "lost-reply" || problem.kind === "unverified");
}

function ProblemNotice({ problem, recovery }: Readonly<{ problem: CommandProblem | null; recovery: Recovery }>) {
  if (recovery.waiting) return <div><Button size="sm" variant="secondary" disabled>{INTAKE_STATUS_COPY.check}</Button></div>;
  const shown: CommandProblem | null = recovery.onCheck !== undefined && !awaitsAnswer(problem) ? { kind: "unverified", message: "" } : problem;
  if (shown === null) return null;
  const view = intakeProblemView(shown);
  const run = view.action === "check" ? recovery.onCheck : recovery.onReload;
  const action = view.action === undefined || run === undefined ? undefined
    : { label: view.action === "check" ? INTAKE_STATUS_COPY.check : INTAKE_STATUS_COPY.reload, disabled: recovery.busy, onClick: run };
  return <div data-intake-problem="">
    <FailureNotice sentence={view.reason === undefined ? view.title : `${view.title}: ${view.reason}`} detail={view.body} action={action} />
  </div>;
}

export function IntakeCommandStatus({ problem, pending, reloading, readFailed, checkPending, onCheck, onReload }: Readonly<{
  problem: CommandProblem | null; pending: string | null; reloading: boolean; readFailed: boolean; checkPending: boolean;
  onCheck: (() => void) | undefined; onReload: () => void;
}>) {
  const waiting = checkPending && (pending === null || !awaitsAnswer(problem));
  const statusPending = pending ?? (checkPending ? "check" : null);
  const announcement = intakeStatusAnnouncement(statusPending, readFailed, reloading);
  const quiet = !readFailed && !reloading && !checkPending && problem === null && onCheck === undefined;
  return <div data-intake-status="" tabIndex={-1} className={cn(
    "flex shrink-0 flex-col gap-[var(--ds-space-tight)] border-b border-ui-stroke px-5 py-3", dsFocus, quiet && "sr-only")}>
    <div className="flex items-center gap-[var(--ds-space-base)]">
      <span role="status" className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
        {announcement !== undefined && <span key={announcement} ref={holdStatusFocus}>{announcement}</span>}
      </span>
      {readFailed && <Button size="sm" variant="link" disabled={pending !== null} onClick={onReload}>{INTAKE_STATUS_COPY.retry}</Button>}
    </div>
    <ProblemNotice problem={problem} recovery={{ busy: statusPending !== null || reloading, waiting, onCheck, onReload }} />
  </div>;
}

type Toggle = Readonly<{ checked: boolean; onChange: (next: boolean) => void }>;
type FooterProps = Readonly<{
  session: IntakeSessionWire; busy: boolean; pending: string | null; review: RejectionReviewEligibility; unchecked: number;
  choices: Readonly<{ reviewed: Toggle; confirmed: Toggle }>;
  actions: Readonly<{ goTo: (step: IntakeStep) => void; onValidate: () => void; onRun: () => void; onEnqueued: () => void; onClose: () => void }>;
}>;

function CheckButton({ session, busy, pending, actions }: FooterProps) {
  const blocked = session.headerRowIndex === null || (session.bindings.length === 0 && session.constants.length === 0);
  return <Button data-intake-check="" variant="primary" loading={pending === "validate"} disabled={busy || blocked} onClick={actions.onValidate}>Check rows</Button>;
}

function sentence(blockers: readonly string[]): string {
  const text = blockers.join("; ");
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

function readyText({ validation, rowCount }: IntakeSessionWire): string {
  if (validation.state === "none") return plural(rowCount, "row");
  const unresolved = validation.unresolvedRows.length;
  return `${String(validation.validRows)} of ${plural(rowCount, "row")} ready${unresolved === 0 ? "" : ` · ${String(unresolved)} to fix or exclude`}`;
}

function ColumnsFooter(props: FooterProps) {
  const { session, actions } = props;
  const missing = intakeReadinessBlockers(session).filter(blocker => blocker.endsWith("has no matched column") || blocker.endsWith("header row is chosen"));
  return <DialogFooter meta={sentence(missing) || readyText(session)}>
    {session.validation.state === "none" ? <CheckButton {...props} /> : <Button variant="primary" onClick={() => actions.goTo("rows")}>Next</Button>}
  </DialogFooter>;
}

function RowsFooter(props: FooterProps) {
  const { session, busy, review, unchecked, choices, actions } = props;
  const { validation } = session;
  if (validation.state === "none") {
    return <DialogFooter meta={unchecked === 0 ? readyText(session) : `${plural(unchecked, "row")} changed since the last check`}><CheckButton {...props} /></DialogFooter>;
  }
  const blocked = validation.unresolvedRows.length > 0 || validation.validRows === 0 || (review.kind === "required" && !review.reviewed);
  return <DialogFooter meta={readyText(session)}>
    {review.kind === "required" && <Checkbox checked={review.reviewed} disabled={busy} label={rejectionReviewLabel(review.rejectedRows)}
      onCheckedChange={next => choices.reviewed.onChange(next === true)} />}
    <Button variant="primary" disabled={blocked} onClick={() => actions.goTo("start")}>Next</Button>
  </DialogFooter>;
}

function startBlockers(session: IntakeSessionWire, review: RejectionReviewEligibility): string[] {
  const open = intakeReadinessBlockers(session);
  return open.length === 0 && review.kind === "required" && !review.reviewed ? [INTAKE_REVIEW_COPY.unresolvedBlocker] : open;
}

function StartFooter({ session, busy, pending, review, choices, actions }: FooterProps) {
  const { validation, rerun, reviewBinding } = session;
  const { confirmed } = choices;
  if (session.reservedManifestId === undefined) return <DialogFooter meta={readyText(session)}><Button onClick={actions.onClose}>Close</Button></DialogFooter>;
  const blockers = startBlockers(session, review);
  const blocked = blockers.length > 0;
  return <DialogFooter meta={sentence(blockers.filter(blocker => blocker !== INTAKE_REVIEW_COPY.uncheckedBlocker)) || readyText(session)}>
    {reviewBinding !== undefined && <Checkbox checked={confirmed.checked} disabled={busy || blocked}
      label={rerun === undefined ? "I confirm this reviewed plan" : `I confirm the comparison with the import from ${formatDayTime(rerun.createdAt)}`}
      onCheckedChange={next => confirmed.onChange(next === true)} />}
    <Button variant="primary" icon={<Play aria-hidden className={dsIcon.md} />} loading={pending === "run"}
      disabled={busy || validation.state === "none" || !confirmed.checked || reviewBinding === undefined || blocked} onClick={actions.onRun}>
      {validation.state === "validated" ? startRunsLabel(validation.validRows) : "Start runs"}
    </Button>
  </DialogFooter>;
}

const STEP_FOOTER = { columns: ColumnsFooter, rows: RowsFooter, start: StartFooter } as const;

export function StepFooter({ step, ...props }: FooterProps & Readonly<{ step: IntakeStep }>) {
  const { session, actions } = props;
  if (session.state === "discarded") return <DialogFooter meta="This session was discarded"><Button onClick={actions.onClose}>Close</Button></DialogFooter>;
  if (session.state === "enqueued") return <DialogFooter meta="Runs started"><Button variant="primary" onClick={actions.onEnqueued}>Show the runs</Button></DialogFooter>;
  const View = STEP_FOOTER[step];
  return <View {...props} />;
}
