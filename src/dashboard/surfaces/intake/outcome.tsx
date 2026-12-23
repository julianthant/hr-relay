import { CircleAlert, Play } from "lucide-react";
import type { ReactNode } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { Button, Checkbox, PanelFooter, Switch } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { formatDayTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { plural } from "../shared/status/format.js";
import { holdStatusFocus, INTAKE_STATUS_COPY, intakeProblemView, intakeStatusAnnouncement, type CommandProblem } from "./intake-model.js";
import { INTAKE_REVIEW_COPY, intakeReadinessBlockers, rejectionReviewLabel, startRunsLabel, type RejectionReviewEligibility } from "./intake-review-model.js";
import type { IntakeStep } from "./intake-stage-model.js";

type Recovery = Readonly<{ busy: boolean; waiting: boolean; onCheck: (() => void) | undefined; onReload: () => void }>;

function ProblemNotice({ problem, recovery }: Readonly<{ problem: CommandProblem | null; recovery: Recovery }>) {
  if (recovery.waiting) return <div><Button size="sm" variant="secondary" disabled>{INTAKE_STATUS_COPY.check}</Button></div>;
  const awaitingResult = problem?.kind === "lost-reply" || problem?.kind === "unverified";
  const shown: CommandProblem | null = recovery.onCheck !== undefined && !awaitingResult ? { kind: "unverified", message: "" } : problem;
  if (shown === null) return null;
  const view = intakeProblemView(shown);
  const run = view.action === "check" ? recovery.onCheck : recovery.onReload;
  const action = view.action === undefined || run === undefined ? undefined
    : { label: view.action === "check" ? INTAKE_STATUS_COPY.check : INTAKE_STATUS_COPY.reload, disabled: recovery.busy, onClick: run };
  return <div data-intake-problem="">
    <FailureNotice whole sentence={view.reason === undefined ? view.title : `${view.title}: ${view.reason}`} detail={view.body} action={action} />
  </div>;
}

export function IntakeCommandStatus({ problem, pending, reloading, readFailed, checkPending, onCheck, onReload }: Readonly<{
  problem: CommandProblem | null; pending: string | null; reloading: boolean; readFailed: boolean; checkPending: boolean;
  onCheck: (() => void) | undefined; onReload: () => void;
}>) {
  const waiting = checkPending && (pending === null || (problem?.kind !== "lost-reply" && problem?.kind !== "unverified"));
  const statusPending = pending ?? (checkPending ? "check" : null);
  const announcement = intakeStatusAnnouncement(statusPending, readFailed, reloading);
  const quiet = announcement === undefined && problem === null && onCheck === undefined;
  return <div data-intake-status="" tabIndex={-1} className={cn(
    "mx-[var(--ds-space-loose)] mt-[var(--ds-space-cozy)] flex shrink-0 flex-col gap-[var(--ds-space-tight)]", dsFocus, quiet && "sr-only")}>
    <div className="flex items-center gap-[var(--ds-space-base)]">
      <span role="status" className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
        {announcement !== undefined && <span key={announcement} ref={holdStatusFocus}>{announcement}</span>}
      </span>
      {readFailed && <Button size="sm" variant="secondary" disabled={pending !== null} onClick={onReload}>{INTAKE_STATUS_COPY.retry}</Button>}
    </div>
    <ProblemNotice problem={problem} recovery={{ busy: statusPending !== null || reloading, waiting, onCheck, onReload }} />
  </div>;
}

type Toggle = Readonly<{ checked: boolean; onChange: (next: boolean) => void }>;
type FooterProps = Readonly<{
  session: IntakeSessionWire; busy: boolean; pending: string | null; review: RejectionReviewEligibility; unchecked: number;
  choices: Readonly<{ reviewed: Toggle; dryRun: Toggle & Readonly<{ supported: boolean }>; confirmed: Toggle }>;
  actions: Readonly<{ goTo: (step: IntakeStep) => void; onValidate: () => void; onRun: () => void; onEnqueued: () => void }>;
}>;

function Footer({ note, attention = false, children }: Readonly<{ note?: string; attention?: boolean; children?: ReactNode }>) {
  return <PanelFooter className="min-h-[52px] flex-wrap gap-x-[var(--ds-space-section)] px-[var(--ds-space-loose)]">
    <span className={cn(dsText.body, "flex min-w-0 flex-1 items-center gap-[var(--ds-space-snug)]", attention ? "text-[color:var(--ds-status-waiting-fg)]" : "text-[color:var(--ds-fg-muted)]")}>
      {attention && <CircleAlert aria-hidden className={cn(dsIcon.sm, "shrink-0")} />}{note}
    </span>
    {children}
  </PanelFooter>;
}

function CheckButton({ session, busy, pending, actions, again = false }: FooterProps & Readonly<{ again?: boolean }>) {
  const blocked = session.headerRowIndex === null || (session.bindings.length === 0 && session.constants.length === 0);
  return <Button variant={again ? "secondary" : "primary"} loading={pending === "validate"} disabled={busy || blocked} onClick={actions.onValidate}>
    {again ? "Check rows again" : "Check rows"}
  </Button>;
}

function sentence(blockers: readonly string[]): string {
  const text = blockers.join("; ");
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

function ColumnsFooter(props: FooterProps) {
  const { session, actions } = props;
  const missing = intakeReadinessBlockers(session).filter(blocker => blocker.endsWith("has no matched column") || blocker.endsWith("header row is chosen"));
  return <Footer note={sentence(missing)} attention={missing.length > 0}>
    {session.validation.state === "none" ? <CheckButton {...props} /> : <Button variant="primary" onClick={() => actions.goTo("rows")}>Continue</Button>}
  </Footer>;
}

function RowsFooter(props: FooterProps) {
  const { session, busy, review, unchecked, choices, actions } = props;
  const { validation } = session;
  if (validation.state === "none") return <Footer note={unchecked === 0 ? undefined : `${plural(unchecked, "row")} changed since the last check`}><CheckButton {...props} /></Footer>;
  const unresolved = validation.unresolvedRows.length;
  const ready = `${String(validation.validRows)} of ${plural(session.rowCount, "row")} ready`;
  return <Footer note={unresolved === 0 ? ready : `${ready} · ${String(unresolved)} to fix or exclude`}>
    {review.kind === "required" && <Checkbox checked={review.reviewed} disabled={busy} label={rejectionReviewLabel(review.rejectedRows)}
      onCheckedChange={next => choices.reviewed.onChange(next === true)} />}
    <CheckButton {...props} again />
    <Button variant="primary" disabled={unresolved > 0 || validation.validRows === 0 || (review.kind === "required" && !review.reviewed)} onClick={() => actions.goTo("start")}>Continue</Button>
  </Footer>;
}

function StartFooter({ session, busy, pending, review, choices, actions }: FooterProps) {
  const { validation, rerun } = session;
  const { dryRun, confirmed } = choices;
  if (session.reservedManifestId === undefined) return <Footer />;
  const open = intakeReadinessBlockers(session);
  const blockers = open.length === 0 && review.kind === "required" && !review.reviewed ? [INTAKE_REVIEW_COPY.unresolvedBlocker] : open;
  const blocked = blockers.length > 0;
  const notes = blockers.filter(blocker => blocker !== INTAKE_REVIEW_COPY.uncheckedBlocker);
  return <Footer note={sentence(notes)} attention={notes.length > 0}>
    {dryRun.supported && <Switch label="Dry run" checked={dryRun.checked} disabled={busy} onCheckedChange={dryRun.onChange} className="!min-h-0 !w-auto !py-0" />}
    {session.reviewBinding !== undefined && <Checkbox checked={confirmed.checked} disabled={busy || blocked}
      label={rerun === undefined ? "I confirm this reviewed plan" : `I confirm the comparison with the import from ${formatDayTime(rerun.createdAt)}`}
      onCheckedChange={next => confirmed.onChange(next === true)} />}
    <Button variant="primary" icon={<Play aria-hidden className={dsIcon.md} />} loading={pending === "run"}
      disabled={busy || validation.state === "none" || !confirmed.checked || session.reviewBinding === undefined || blocked} onClick={actions.onRun}>
      {validation.state === "validated" ? startRunsLabel(validation.validRows) : "Start runs"}
    </Button>
  </Footer>;
}

const STEP_FOOTER = { columns: ColumnsFooter, rows: RowsFooter, start: StartFooter } as const;

export function StepFooter({ step, ...props }: FooterProps & Readonly<{ step: IntakeStep }>) {
  if (props.session.state === "discarded") return <Footer note="This session was discarded" attention />;
  if (props.session.state === "enqueued") return <Footer><Button variant="primary" onClick={props.actions.onEnqueued}>Show the runs</Button></Footer>;
  const View = STEP_FOOTER[step];
  return <View {...props} />;
}
