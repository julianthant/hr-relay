import { CheckCircle2, Play } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Banner, Button, CountBadge, Disclosure, KeyValueList, MetaLine, Switch } from "../../ds/ui.js";
import { dsFocus, dsIcon, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { plural, shortHash } from "../shared/status/format.js";
import {
  holdStatusFocus, INTAKE_STATUS_COPY, intakeProblemView, intakeStatusAnnouncement, layoutFingerprint, layoutMetaItems, type CommandProblem,
} from "./intake-model.js";
import { INTAKE_REVIEW_COPY, intakeReadinessBlockers, startRunsLabel, type RejectionReviewEligibility } from "./intake-review-model.js";
import { IdentifierPopover } from "./manifest.js";
import type { IntakeConfirmation } from "./intake-command-model.js";

const CONFIRMATION_TITLE = {
  applied: "Earlier update confirmed",
  accepted: "Earlier step accepted without a change",
} satisfies Record<IntakeConfirmation, string>;

type Recovery = Readonly<{ busy: boolean; waiting: boolean; onCheck: (() => void) | undefined; onReload: () => void }>;

function isAwaitingResult(problem: CommandProblem | null): boolean {
  return problem?.kind === "lost-reply" || problem?.kind === "unverified";
}

function ProblemBanner({ problem, recovery }: Readonly<{ problem: CommandProblem | null; recovery: Recovery }>) {
  if (recovery.waiting) {
    return <div><Button size="sm" variant="secondary" disabled>{INTAKE_STATUS_COPY.check}</Button></div>;
  }
  const shown: CommandProblem | null = recovery.onCheck !== undefined && !isAwaitingResult(problem)
    ? { kind: "unverified", message: "" } : problem;
  if (shown === null) return null;
  const view = intakeProblemView(shown);
  const label = view.action === "check" ? INTAKE_STATUS_COPY.check : INTAKE_STATUS_COPY.reload;
  const run = view.action === "check" ? recovery.onCheck : recovery.onReload;
  const action = view.action === undefined || run === undefined ? undefined
    : <Button size="sm" variant="secondary" disabled={recovery.busy} onClick={event => {
      if (view.action === "check" && document.activeElement === event.currentTarget) {
        event.currentTarget.closest<HTMLElement>("[data-intake-status]")?.focus();
      }
      run();
    }}>{label}</Button>;
  return (
    <div data-intake-problem="" className="flex flex-col gap-[var(--ds-space-tight)]">
      <Banner tone="warning" title={view.title} action={action}>{view.body}</Banner>
      {view.facts.length > 0 && (
        <Disclosure summary={INTAKE_STATUS_COPY.details}>
          <KeyValueList items={view.facts} />
        </Disclosure>
      )}
    </div>
  );
}

function HistoricalConfirmation({ confirmation }: Readonly<{ confirmation: IntakeConfirmation }>) {
  return (
    <div ref={node => {
      if (node?.closest("[data-intake-status]") === document.activeElement) holdStatusFocus(node)?.();
    }} className={cn(
      dsRadius.md,
      "flex items-start gap-[var(--ds-space-base)] border p-[var(--ds-space-cozy)]",
      "border-[color:var(--ds-success-border)] bg-[var(--ds-success-bg)]",
    )}>
      <CheckCircle2 aria-hidden className={cn(dsIcon.lg, "mt-px shrink-0 text-[color:var(--ds-success-fg)]")} />
      <div className="flex min-w-0 flex-1 flex-col gap-[var(--ds-space-tight)]">
        <div className={cn(dsText.ui, "font-semibold text-[color:var(--ds-fg)]")}>{CONFIRMATION_TITLE[confirmation]}</div>
        <div className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
          The latest session includes the changes made since that step.
        </div>
      </div>
    </div>
  );
}

export function IntakeCommandStatus({ problem, confirmation, pending, reloading, readFailed, checkPending, onCheck, onReload }: Readonly<{
  problem: CommandProblem | null; pending: string | null; reloading: boolean; readFailed: boolean; checkPending: boolean;
  confirmation: IntakeConfirmation | null;
  onCheck: (() => void) | undefined; onReload: () => void;
}>) {
  const waiting = checkPending && (pending === null || !isAwaitingResult(problem));
  const statusPending = pending ?? (checkPending ? "check" : null);
  const announcement = intakeStatusAnnouncement(statusPending, readFailed, reloading);
  return (
    <div
      data-intake-status=""
      tabIndex={-1}
      className={cn(
        "flex flex-col gap-[var(--ds-space-tight)]",
        dsFocus,
        announcement === undefined && problem === null && confirmation === null && onCheck === undefined && "sr-only",
      )}
    >
      <div role="status" className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>
        {announcement !== undefined && <span data-intake-progress="" key={announcement} ref={holdStatusFocus}>{announcement}</span>}
        {announcement === undefined && confirmation !== null && <HistoricalConfirmation confirmation={confirmation} />}
      </div>
      {readFailed && (
        <div>
          <Button size="sm" variant="secondary" disabled={pending !== null} onClick={onReload}>
            {INTAKE_STATUS_COPY.retry}
          </Button>
        </div>
      )}
      <ProblemBanner problem={problem} recovery={{ busy: statusPending !== null || reloading, waiting, onCheck, onReload }} />
    </div>
  );
}

type DryRunControl = Readonly<{ supported: boolean; checked: boolean; onChange: (next: boolean) => void }>;
type Confirmation = Readonly<{ confirmed: boolean; onConfirm: (next: boolean) => void }>;

function OutcomeSummary({ session, blockers, rejectedRows }: Readonly<{ session: IntakeSessionWire; blockers: readonly string[]; rejectedRows: number }>) {
  const validation = session.validation;
  const fingerprint = layoutFingerprint(session);
  return (
    <span className="flex min-w-0 flex-col gap-[var(--ds-space-hair)]">
      {validation.state === "validated" ? (
        <span className="flex items-center gap-[var(--ds-space-snug)]">
          <CountBadge value={validation.validRows} tone={validation.validRows > 0 ? "success" : "warning"} />
          <span className={cn(dsText.body, "text-[color:var(--ds-fg)]")}>
            {`of ${plural(session.rowCount, "row")} would run`}
          </span>
          <MetaLine
            items={[
              `${String(validation.unresolvedRows.length)} unresolved`,
              `${String(rejectedRows)} in rejection history`,
              `${String(validation.excluded.length)} excluded`,
            ]}
          />
        </span>
      ) : (
        <span className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
          {`Not ready — ${blockers.join(" and ")}.`}
        </span>
      )}
      {validation.state === "validated" && blockers.length > 0 && (
        <span className={cn(dsText.meta, "text-[color:var(--ds-status-waiting-fg)]")}>
          {`Run is blocked: ${blockers.join("; ")}.`}
        </span>
      )}
      <span className="flex items-center gap-[var(--ds-space-snug)]">
        <MetaLine tone="faint" items={layoutMetaItems(session)} />
        {fingerprint !== undefined && (
          <IdentifierPopover
            label="Show full layout ID"
            title="Layout ID"
            facts={[{ key: "layout", value: fingerprint }]}
          />
        )}
      </span>
    </span>
  );
}

function ConfirmSwitch({ session, busy, blocked, confirmation }: Readonly<{ session: IntakeSessionWire; busy: boolean; blocked: boolean; confirmation: Confirmation }>) {
  if (session.reviewBinding === undefined || session.state !== "validated") return null;
  return <Switch checked={confirmation.confirmed} disabled={busy || blocked} className="!min-h-0 !w-auto !py-0"
    label={session.rerun === undefined ? "I confirm this reviewed plan" : `I confirm comparison with ${shortHash(session.rerun.intakeManifestId)}`}
    onCheckedChange={confirmation.onConfirm} />;
}

type ActionProps = Readonly<{
  session: IntakeSessionWire; busy: boolean; pending: string | null; blocked: boolean; validationBlocked: boolean;
  dryRun: DryRunControl; confirmation: Confirmation; onValidate: () => void; onRun: () => void;
}>;

function RunActions({ session, busy, pending, blocked, validationBlocked, dryRun, confirmation, onValidate, onRun }: ActionProps) {
  const validation = session.validation;
  const validated = validation.state === "validated";
  const closed = session.state === "enqueued" || session.state === "discarded";
  return <>
    {dryRun.supported && (
      <Switch label="Dry run" checked={dryRun.checked} disabled={busy} onCheckedChange={dryRun.onChange} className="!min-h-0 !w-auto !py-0" />
    )}
    <Button
      variant="secondary"
      loading={pending === "validate"}
      disabled={busy || validationBlocked || closed}
      onClick={onValidate}
    >
      {validated ? "Re-validate" : "Validate"}
    </Button>
    <ConfirmSwitch session={session} busy={busy} blocked={blocked} confirmation={confirmation} />
    <Button
      variant="primary"
      icon={<Play aria-hidden className={dsIcon.md} />}
      loading={pending === "run"}
      disabled={busy || !validated || !confirmation.confirmed || session.reviewBinding === undefined || blocked || closed}
      onClick={onRun}
    >
      {validation.state === "validated" ? startRunsLabel(validation.validRows) : "Start runs"}
    </Button>
  </>;
}

export function OutcomeBand({ session, busy, pending, rejectionReview, dryRun, confirmation, onValidate, onRun }: Readonly<{
  session: IntakeSessionWire; busy: boolean; pending: string | null; rejectionReview: RejectionReviewEligibility;
  dryRun: DryRunControl; confirmation: Confirmation; onValidate: () => void; onRun: () => void;
}>) {
  const validationBlocked = session.headerRowIndex === null || (session.bindings.length === 0 && session.constants.length === 0);
  const blockers = [...intakeReadinessBlockers(session), ...(rejectionReview.kind === "required" && !rejectionReview.reviewed ? [INTAKE_REVIEW_COPY.unresolvedBlocker] : [])];
  return (
    <div
      className={cn(
        "sticky bottom-0 flex flex-wrap items-center gap-[var(--ds-space-base)]",
        "border-t border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
        "px-[var(--ds-space-loose)] py-[var(--ds-space-base)]",
      )}
    >
      <OutcomeSummary session={session} blockers={blockers} rejectedRows={rejectionReview.rejectedRows} />
      <span className="flex-1" />
      <RunActions session={session} busy={busy} pending={pending} blocked={blockers.length > 0} validationBlocked={validationBlocked}
        dryRun={dryRun} confirmation={confirmation} onValidate={onValidate} onRun={onRun} />
    </div>
  );
}
