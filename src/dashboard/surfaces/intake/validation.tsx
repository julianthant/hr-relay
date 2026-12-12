import { Check, CheckCircle2, ListChecks, X } from "lucide-react";
import { useRef, useState } from "react";
import type { z } from "zod";
import type { RowRejectSchema } from "../../../models/intake/manifest.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge,
  Button,
  Panel,
  dsIcon,
  dsText,
  EmptyState,
  Field,
  Input,
  MetaLine,
  SectionLabel,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Well,
} from "../../ds/ui.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import {
  correctionEditorLabel,
  correctionText,
  exclusionEditorLabel,
  INTAKE_REVIEW_CONTROL_NAMES,
  INTAKE_REVIEW_COPY,
  REJECT_KIND_LABEL,
  rejectionReviewLabel,
  rejectRawText,
} from "./intake-model.js";

type RowReject = z.infer<typeof RowRejectSchema>;

/* ── validation review ────────────────────────────────────────────────────── */

/** Resolve each source row once through correction or reasoned exclusion; there is no ignore arm. */
export function ValidationReview({
  session,
  busy,
  pending,
  reviewed,
  onReviewed,
  onCorrect,
  onExclude,
}: {
  session: IntakeSessionWire;
  busy: boolean;
  pending: string | null;
  reviewed: boolean;
  onReviewed: (next: boolean) => void;
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}) {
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
  const rejects = [...validation.rejected].sort((left, right) => left.sourceRow - right.sourceRow);
  const locked = busy || session.state === "enqueued" || session.state === "discarded";
  // Label correction targets with operator field names, not transport paths.
  const labelOf = (targetFieldId: string): string =>
    session.targets.find((target) => target.targetFieldId === targetFieldId)?.label ?? targetFieldId;
  // Name the checkbox from the visible label; label-for alone does not name Radix’s button.
  const reviewLabel = rejects.length === 0 ? "" : rejectionReviewLabel(new Set(rejects.map((reject) => reject.sourceRow)).size);

  return (
    <div className="flex flex-col gap-[var(--ds-space-loose)]">
      <MetaLine
        items={[
          `validated ${formatTime(validation.validatedAt)}`,
          `values read as of ${formatTime(validation.readAt)}`,
        ]}
      />

      {rejects.length === 0 && validation.excluded.length === 0 && session.corrections.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 aria-hidden className={dsIcon.lg} />}
          title={INTAKE_REVIEW_COPY.noRejectionsTitle}
          description={INTAKE_REVIEW_COPY.noRejectionsDescription}
        />
      ) : (
        <>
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

          {/* Keep recorded corrections visible after they remove rows from the rejection list. */}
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
        </>
      )}
    </div>
  );
}

function RejectedRowsTable({
  rejects,
  locked,
  pending,
  labelOf,
  onCorrect,
  onExclude,
}: {
  rejects: readonly RowReject[];
  locked: boolean;
  pending: string | null;
  labelOf: (targetFieldId: string) => string;
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}) {
  const [correction, setCorrection] = useState<Readonly<{
    sourceRow: number;
    field: string;
    value: string;
  }> | null>(null);
  const [exclusion, setExclusion] = useState<Readonly<{ sourceRow: number; reason: string }> | null>(null);
  // Cancel unmounts its own button; hand focus back to the row button that opened the editor.
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const opener = (key: string) => (node: HTMLButtonElement | null) => {
    if (node === null) openers.current.delete(key);
    else openers.current.set(key, node);
  };
  const cancelTo = (key: string, close: () => void) => () => {
    openers.current.get(key)?.focus();
    close();
  };

  return (
    <div className="flex flex-col gap-[var(--ds-space-cozy)]">
      <div className="overflow-x-auto">
        <Table label={INTAKE_REVIEW_COPY.tableLabel}>
          <THead>
            <TR>
              <TH align="right">{INTAKE_REVIEW_COPY.columns[0]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[1]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[2]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[3]}</TH>
              <TH align="right">{INTAKE_REVIEW_COPY.columns[4]}</TH>
            </TR>
          </THead>
          <TBody>
            {rejects.map((reject) => {
              const correctable = reject.kind === "cell-coercion" || reject.kind === "field-schema";
              const raw = rejectRawText(reject);
              return (
                <TR key={reject.rejectId}>
                  <TD numeric align="right">{String(reject.sourceRow)}</TD>
                  <TD>
                    <Badge tone={reject.kind === "duplicate-identity" || reject.kind === "cross-field" ? "warning" : "danger"}>
                      {REJECT_KIND_LABEL[reject.kind]}
                    </Badge>
                  </TD>
                  <TD>
                    <span className="flex flex-col">
                      <span className={cn(dsText.body, "text-[color:var(--ds-fg)]")}>{"field" in reject ? reject.field : "—"}</span>
                      {"column" in reject && <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>“{reject.column.header}”</span>}
                      {raw !== undefined && <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>{raw}</span>}
                    </span>
                  </TD>
                  <TD className="max-w-[420px]">
                    <span className="block">{reject.reason}</span>
                    <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>{`code ${reject.code}`}</span>
                  </TD>
                  <TD align="right">
                    <span className="flex justify-end gap-[var(--ds-space-tight)]">
                      {correctable && "field" in reject && (
                        <Button
                          ref={opener(`fix:${String(reject.sourceRow)}:${reject.field}`)}
                          size="sm"
                          variant="outline"
                          className="relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']"
                          disabled={locked}
                          aria-label={`${INTAKE_REVIEW_COPY.fixCell}, row ${String(reject.sourceRow)}, ${labelOf(reject.field)}`}
                          onClick={() => {
                            setExclusion(null);
                            setCorrection({ sourceRow: reject.sourceRow, field: reject.field, value: "" });
                          }}
                        >
                          {INTAKE_REVIEW_COPY.fixCell}
                        </Button>
                      )}
                      <Button
                        ref={opener(`exclude:${String(reject.sourceRow)}`)}
                        size="sm"
                        variant="outline"
                        className="relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']"
                        disabled={locked}
                        aria-label={`Exclude row ${String(reject.sourceRow)}`}
                        onClick={() => {
                          setCorrection(null);
                          setExclusion({ sourceRow: reject.sourceRow, reason: "" });
                        }}
                      >
                        {INTAKE_REVIEW_COPY.exclude}
                      </Button>
                    </span>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </div>

      {correction !== null && (
        <Panel variant="card"
          key={`${String(correction.sourceRow)}:${correction.field}`}
          role="region"
          aria-labelledby="intake-correction-editor-heading"
          className="flex flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]"
        >
          <span
            id="intake-correction-editor-heading"
            className={cn(dsText.ui, "font-medium", "text-[color:var(--ds-fg)]")}
          >
            {correctionEditorLabel(correction.sourceRow, labelOf(correction.field))}
          </span>
          <Field label={INTAKE_REVIEW_COPY.correctedValue} description={INTAKE_REVIEW_COPY.correctionDescription}>
            <Input
              autoFocus
              autoComplete="off"
              name={INTAKE_REVIEW_CONTROL_NAMES.correctedValue}
              value={correction.value}
              disabled={locked}
              onChange={(event) => setCorrection({ ...correction, value: event.currentTarget.value })}
            />
          </Field>
          <span className="flex justify-end gap-[var(--ds-space-base)]">
            <Button variant="secondary" icon={<X aria-hidden className={dsIcon.md} />} disabled={locked} onClick={cancelTo(`fix:${String(correction.sourceRow)}:${correction.field}`, () => setCorrection(null))}>
              {INTAKE_REVIEW_COPY.cancel}
            </Button>
            <Button
              variant="primary"
              icon={<Check aria-hidden className={dsIcon.md} />}
              disabled={locked || correction.value.trim() === ""}
              loading={pending === `fix:${String(correction.sourceRow)}:${correction.field}`}
              onClick={() => onCorrect(correction.sourceRow, correction.field, correction.value)}
            >
              {INTAKE_REVIEW_COPY.reCoerce}
            </Button>
          </span>
        </Panel>
      )}

      {exclusion !== null && (
        <Panel variant="card"
          key={String(exclusion.sourceRow)}
          role="region"
          aria-labelledby="intake-exclusion-editor-heading"
          className="flex flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]"
        >
          <span
            id="intake-exclusion-editor-heading"
            className={cn(dsText.ui, "font-medium", "text-[color:var(--ds-fg)]")}
          >
            {exclusionEditorLabel(exclusion.sourceRow)}
          </span>
          <Field
            label={INTAKE_REVIEW_COPY.reason}
            required
            error={exclusion.reason.trim() === "" ? INTAKE_REVIEW_COPY.exclusionError : null}
            description={INTAKE_REVIEW_COPY.exclusionDescription}
          >
            <Input
              autoFocus
              autoComplete="off"
              name={INTAKE_REVIEW_CONTROL_NAMES.exclusionReason}
              value={exclusion.reason}
              disabled={locked}
              placeholder={INTAKE_REVIEW_COPY.exclusionPlaceholder}
              onChange={(event) => setExclusion({ ...exclusion, reason: event.currentTarget.value })}
            />
          </Field>
          <span className="flex justify-end gap-[var(--ds-space-base)]">
            <Button variant="secondary" icon={<X aria-hidden className={dsIcon.md} />} disabled={locked} onClick={cancelTo(`exclude:${String(exclusion.sourceRow)}`, () => setExclusion(null))}>
              {INTAKE_REVIEW_COPY.cancel}
            </Button>
            <Button
              variant="primary"
              icon={<Check aria-hidden className={dsIcon.md} />}
              disabled={locked || exclusion.reason.trim() === ""}
              loading={pending === `exclude:${String(exclusion.sourceRow)}`}
              onClick={() => onExclude(exclusion.sourceRow, exclusion.reason.trim())}
            >
              {INTAKE_REVIEW_COPY.excludeWithReason}
            </Button>
          </span>
        </Panel>
      )}
    </div>
  );
}
