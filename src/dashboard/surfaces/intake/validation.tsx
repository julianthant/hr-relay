import { CheckCircle2, ListChecks } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { dsIcon, dsText, EmptyState, MetaLine, SectionLabel, Switch, Well } from "../../ds/ui.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/utils.js";
import { correctionText, INTAKE_REVIEW_COPY, rejectionReviewLabel } from "./intake-review-model.js";
import { RejectedRowsTable } from "./rejected-rows.js";

type Validated = Extract<IntakeSessionWire["validation"], { state: "validated" }>;

function ReviewHistory({ session, validation, labelOf }: Readonly<{ session: IntakeSessionWire; validation: Validated; labelOf: (targetFieldId: string) => string }>) {
  return <>
    {session.corrections.length > 0 && (
      <Well aria-label="Corrected cells" className="flex flex-col gap-[var(--ds-space-tight)]">
        <SectionLabel>{INTAKE_REVIEW_COPY.corrections}</SectionLabel>
        {session.corrections.map((correction) => (
          <span
            key={`${String(correction.sourceRow)}:${correction.field}`}
            className={cn(dsText.body, "flex flex-wrap items-baseline gap-[var(--ds-space-snug)] text-[color:var(--ds-fg-secondary)]")}
          >
            {`row ${String(correction.sourceRow)} · ${correctionText(correction, labelOf(correction.field))}`}
          </span>
        ))}
      </Well>
    )}

    {validation.excluded.length > 0 && (
      <Well aria-label="Excluded rows" className="flex flex-col gap-[var(--ds-space-tight)]">
        <SectionLabel>{INTAKE_REVIEW_COPY.exclusions}</SectionLabel>
        {session.exclusions.map((exclusion) => (
          <span key={exclusion.sourceRow} className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
            {`row ${String(exclusion.sourceRow)} — ${exclusion.reason}`}
          </span>
        ))}
      </Well>
    )}
  </>;
}

type ReviewProps = Readonly<{
  session: IntakeSessionWire;
  busy: boolean;
  pending: string | null;
  reviewed: boolean;
  onReviewed: (next: boolean) => void;
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}>;

function ValidatedReview({ session, validation, busy, pending, reviewed, onReviewed, onCorrect, onExclude }: ReviewProps & Readonly<{ validation: Validated }>) {
  const rejects = [...validation.rejected].sort((left, right) => left.sourceRow - right.sourceRow);
  const locked = busy || session.state === "enqueued" || session.state === "discarded";
  const labelOf = (targetFieldId: string): string =>
    session.targets.find((target) => target.targetFieldId === targetFieldId)?.label ?? targetFieldId;
  const reviewLabel = rejects.length === 0 ? "" : rejectionReviewLabel(new Set(rejects.map((reject) => reject.sourceRow)).size);

  if (rejects.length === 0 && validation.excluded.length === 0 && session.corrections.length === 0) {
    return (
      <EmptyState
        icon={<CheckCircle2 aria-hidden className={dsIcon.lg} />}
        title={INTAKE_REVIEW_COPY.noRejectionsTitle}
        description={INTAKE_REVIEW_COPY.noRejectionsDescription}
      />
    );
  }
  return <>
    {rejects.length > 0 && (
      <>
        <RejectedRowsTable
          rejects={rejects}
          locked={locked}
          pending={pending}
          labelOf={labelOf}
          onCorrect={onCorrect}
          onExclude={onExclude}
        />
        <Switch
          checked={reviewed}
          disabled={locked}
          className="min-h-11 items-center"
          onCheckedChange={onReviewed}
          label={reviewLabel}
          description={INTAKE_REVIEW_COPY.reviewDescription}
        />
      </>
    )}
    <ReviewHistory session={session} validation={validation} labelOf={labelOf} />
  </>;
}

export function ValidationReview(props: ReviewProps) {
  const { session } = props;
  if (session.validation.state === "none") {
    return (
      <EmptyState
        icon={<ListChecks aria-hidden className={dsIcon.lg} />}
        title="This mapping has not been validated"
        description={
          session.bindings.length === 0
            ? "Bind at least one column, then validate to see which rows this file can actually run."
            : "Every mapping change clears the previous result, so the review below always describes the current mapping. Validate to rebuild it."
        }
      />
    );
  }
  const validation = session.validation;
  return (
    <div className="flex flex-col gap-[var(--ds-space-loose)]">
      <MetaLine
        items={[
          `validated ${formatTime(validation.validatedAt)}`,
          `values read as of ${formatTime(validation.readAt)}`,
        ]}
      />
      <ValidatedReview {...props} validation={validation} />
    </div>
  );
}
