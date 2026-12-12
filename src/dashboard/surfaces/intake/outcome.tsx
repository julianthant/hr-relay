import { Play } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Button, CountBadge, dsIcon, dsText, MetaLine, Switch } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import { shortHash } from "../shared/status/format.js";
import { layoutFingerprint, layoutMetaItems } from "./intake-model.js";
import { INTAKE_REVIEW_COPY, intakeReadinessBlockers, startRunsLabel, type RejectionReviewEligibility } from "./intake-review-model.js";
import { IdentifierPopover } from "./manifest.js";

/* ── outcome band ─────────────────────────────────────────────────────────── */

/** Client blockers are explanatory; the kernel alone decides manifest readiness. */
export function OutcomeBand({
  session,
  busy,
  pending,
  rejectionReview,
  supportsDryRun,
  dryRun,
  onDryRun,
  onValidate,
  onRun,
  confirmed,
  onConfirm,
}: {
  session: IntakeSessionWire;
  busy: boolean;
  pending: string | null;
  rejectionReview: RejectionReviewEligibility;
  supportsDryRun: boolean;
  dryRun: boolean;
  onDryRun: (next: boolean) => void;
  onValidate: () => void;
  onRun: () => void;
  confirmed: boolean;
  onConfirm: (next: boolean) => void;
}) {
  const validation = session.validation;
  const noHeader = session.headerRowIndex === null;
  const nothingBound = session.bindings.length === 0 && session.constants.length === 0;
  const validationBlockers = [
    noHeader ? "no header row is settled" : undefined,
    nothingBound ? "no column is bound" : undefined,
  ].filter((entry): entry is string => entry !== undefined);

  const blockers = [...intakeReadinessBlockers(session), ...(rejectionReview.kind === "required" && !rejectionReview.reviewed ? [INTAKE_REVIEW_COPY.unresolvedBlocker] : [])];
  const validated = validation.state === "validated";
  const rejectedRows = rejectionReview.rejectedRows;
  const fingerprint = layoutFingerprint(session);

  return (
    <div
      className={cn(
        "sticky bottom-0 flex flex-wrap items-center gap-[var(--ds-space-base)]",
        "border-t border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
        "px-[var(--ds-space-loose)] py-[var(--ds-space-base)]",
      )}
    >
      <span className="flex min-w-0 flex-col gap-[var(--ds-space-hair)]">
        {validated ? (
          <span className="flex items-center gap-[var(--ds-space-snug)]">
            <CountBadge value={validation.validRows} tone={validation.validRows > 0 ? "success" : "warning"} />
            <span className={cn(dsText.body, "text-[color:var(--ds-fg)]")}>
              {`of ${String(session.rowCount)} rows would run`}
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
            {blockers.length > 0
              ? `Not ready — ${blockers.join(" and ")}.`
              : "This mapping has not been validated, so nothing is known about its rows yet."}
          </span>
        )}
        {blockers.length > 0 && (
          <span className={cn(dsText.meta, "text-[color:var(--ds-status-waiting-fg)]")}>
            {`Run is blocked: ${blockers.join("; ")}.`}
          </span>
        )}
        {/* Keep layout provenance beside decisions so operators can verify their fencing basis. */}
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

      <span className="flex-1" />

      {supportsDryRun && (
        <Switch label="Dry run" checked={dryRun} disabled={busy} onCheckedChange={onDryRun} className="!min-h-0 !w-auto !py-0" />
      )}

      <Button
        variant="secondary"
        loading={pending === "validate"}
        disabled={busy || validationBlockers.length > 0 || session.state === "enqueued" || session.state === "discarded"}
        onClick={onValidate}
      >
        {validated ? "Re-validate" : "Validate"}
      </Button>
      {session.reviewBinding !== undefined && session.state === "validated" && (
        <Switch checked={confirmed} disabled={busy || blockers.length > 0} className="!min-h-0 !w-auto !py-0"
          label={session.rerun === undefined ? "I confirm this reviewed plan" : `I confirm comparison with ${shortHash(session.rerun.intakeManifestId)}`}
          onCheckedChange={onConfirm} />
      )}
      <Button
        variant="primary"
        icon={<Play aria-hidden className={dsIcon.md} />}
        loading={pending === "run"}
        disabled={busy || !validated || !confirmed || session.reviewBinding === undefined || blockers.length > 0 || session.state === "enqueued" || session.state === "discarded"}
        onClick={onRun}
      >
        {validated ? startRunsLabel(validation.validRows) : "Start runs"}
      </Button>
    </div>
  );
}
