import { useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { plural } from "../shared/status/format.js";

export const INTAKE_REVIEW_COPY = Object.freeze({
  tableLabel: "Rows",
  columns: Object.freeze(["Row", "Status", "Field", "Value", "Reason"]),
  notChecked: "Rows not checked yet",
  noRejections: "No rejected rows",
  fixCell: "Fix",
  exclude: "Exclude",
  correctedValue: "Corrected value",
  cancel: "Cancel",
  save: "Save",
  reason: "Reason",
  uncheckedBlocker: "rows not checked",
  unresolvedBlocker: "rejected rows not read",
});

export const INTAKE_REVIEW_CONTROL_NAMES = Object.freeze({
  correctedValue: "intake-corrected-value",
  exclusionReason: "intake-exclusion-reason",
});

function reviewedSourceRow(sourceRow: number): string {
  if (!Number.isInteger(sourceRow) || sourceRow < 1) {
    throw new Error(`intake rejection editor requires a positive source row, received ${String(sourceRow)}`);
  }
  return String(sourceRow);
}

export function correctionEditorLabel(sourceRow: number, targetLabel: string): string {
  const label = targetLabel.trim();
  if (label === "") throw new Error("intake correction editor requires a non-empty target label");
  return `Correct row ${reviewedSourceRow(sourceRow)} · ${label}`;
}

export function exclusionEditorLabel(sourceRow: number): string {
  return `Exclude row ${reviewedSourceRow(sourceRow)}`;
}

export type RejectionReviewEligibility =
  | Readonly<{ kind: "not-required"; rejectedRows: 0 }>
  | Readonly<{
    kind: "required";
    rejectedRows: number;
    reviewKey: string;
    reviewed: boolean;
  }>;

export function rejectionReviewEligibility(
  session: IntakeSessionWire,
  reviewedKey: string | undefined,
): RejectionReviewEligibility {
  if (session.validation.state !== "validated") return { kind: "not-required", rejectedRows: 0 };

  const rejectedRows = new Set(session.validation.rejected.map((reject) => reject.sourceRow)).size;
  if (rejectedRows === 0) return { kind: "not-required", rejectedRows: 0 };

  const reviewKey = [
    session.intakeSessionId,
    String(session.expectedVersion),
    session.validation.validatedAt,
    ...session.validation.rejected
      .map((reject) => `${String(reject.sourceRow)}:${reject.rejectId}`)
      .sort((left, right) => left.localeCompare(right)),
  ].join("|");
  return {
    kind: "required",
    rejectedRows,
    reviewKey,
    reviewed: reviewedKey === reviewKey,
  };
}

export function useIntakeChoices(session: IntakeSessionWire | undefined) {
  const [reviewedKey, setReviewedKey] = useState<string>();
  const [confirmedReview, setConfirmedReview] = useState<string>();
  const [dryRun, setDryRun] = useState(false);
  const review: RejectionReviewEligibility = session === undefined ? { kind: "not-required", rejectedRows: 0 } : rejectionReviewEligibility(session, reviewedKey);
  const confirmKey = session?.reviewBinding === undefined ? undefined : `${session.reviewBinding}:${String(dryRun)}`;
  return {
    review, dryRun, setDryRun,
    reviewed: { checked: review.kind === "required" && review.reviewed, onChange: (next: boolean) => setReviewedKey(next && review.kind === "required" ? review.reviewKey : undefined) },
    confirmed: { checked: confirmKey !== undefined && confirmedReview === confirmKey, onChange: (next: boolean) => setConfirmedReview(next ? confirmKey : undefined) },
  };
}

export function rejectionReviewLabel(rejectedRows: number): string {
  if (!Number.isInteger(rejectedRows) || rejectedRows < 1) {
    throw new Error(`rejection review label requires a positive row count, received ${String(rejectedRows)}`);
  }
  return `I have read all ${String(rejectedRows)} rejected row${rejectedRows === 1 ? "" : "s"}`;
}

export function startRunsLabel(validRows: number): string {
  if (!Number.isInteger(validRows) || validRows < 0) {
    throw new Error(`start-runs label requires a non-negative row count, received ${String(validRows)}`);
  }
  return `Start ${String(validRows)} ${validRows === 1 ? "run" : "runs"}`;
}

export function intakeReadinessBlockers(session: IntakeSessionWire): string[] {
  const assigned = new Set([...session.bindings.map(row => row.targetFieldId), ...session.constants.map(row => row.targetFieldId)]);
  const missing = session.targets.filter(target => target.required && !assigned.has(target.targetFieldId));
  const blockers = missing.map(target => `${target.label} has no matched column`);
  if (session.headerRowIndex === null) blockers.push("no header row is chosen");
  if (session.validation.state === "none") blockers.push(INTAKE_REVIEW_COPY.uncheckedBlocker);
  else {
    if (session.validation.unresolvedRows.length > 0) blockers.push(`${plural(session.validation.unresolvedRows.length, "rejected row")} to fix or exclude`);
    if (session.validation.validRows === 0) blockers.push("no valid rows");
  }
  return blockers;
}
