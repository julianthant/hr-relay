import type { z } from "zod";
import type { RowRejectSchema } from "../../../models/intake/manifest.js";
import type { IntakeRowCorrectionSchema } from "../../../models/intake/session.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { plural } from "../shared/status/format.js";

type IntakeRowCorrection = z.infer<typeof IntakeRowCorrectionSchema>;
type RowReject = z.infer<typeof RowRejectSchema>;

export const INTAKE_REVIEW_COPY = Object.freeze({
  tableLabel: "Rejected rows",
  columns: Object.freeze(["Row", "Kind", "Field / column", "Why", "Resolve"]),
  noRejectionsTitle: "No rejections",
  noRejectionsDescription: "Every row passed the checks for the matched columns. Nothing needs review, so these rows can run.",
  fixCell: "Fix cell",
  exclude: "Exclude…",
  correctedValue: "Corrected value",
  correctionDescription: "Your file is not changed. Relay keeps your correction beside the original value and checks it again before the row can run.",
  cancel: "Cancel",
  reCoerce: "Save and recheck",
  reason: "Reason",
  exclusionError: "Enter a reason to exclude this row.",
  exclusionDescription: "Relay saves your reason with the time, so the run record shows this row was skipped on purpose.",
  exclusionPlaceholder: "Duplicate line, already filed last week",
  excludeWithReason: "Exclude with this reason",
  corrections: "Corrections",
  exclusions: "Exclusions",
  reviewDescription: "Rejection history includes corrected and excluded rows.",
  unresolvedBlocker: "rejection history has not been reviewed",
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

export function correctionText(correction: IntakeRowCorrection, fieldLabel: string): string {
  return `${fieldLabel} → “${correction.correctedValue}”`;
}

export function rejectRawText(reject: RowReject): string | undefined {
  if (reject.kind !== "cell-coercion" && reject.kind !== "field-schema") return undefined;
  const raw = reject.raw;
  if (raw.state === "redacted") return `In the file: hidden (${raw.classification})`;
  if (raw.state === "transformed") return `In the file: ${String(raw.value)} (${raw.transform})`;
  if (typeof raw.value === "object" && raw.value !== null) return "In the file: a value with several parts";
  return `In the file: ${String(raw.value) || "empty"}`;
}

export const REJECT_KIND_LABEL: Record<RowReject["kind"], string> = {
  "unmapped-required": "No matched column",
  "cell-coercion": "Cell could not be read",
  "field-schema": "Value not accepted",
  "workflow-schema": "Row rejected by the workflow",
  "duplicate-identity": "Duplicate person",
  "cross-field": "Fields disagree",
};

export const REJECT_KIND_NEXT_STEP: Record<RowReject["kind"], string> = {
  "unmapped-required": "Match a column to this field on Mapping, then check the rows again.",
  "cell-coercion": "Fix the cell, or exclude the row with a reason.",
  "field-schema": "Fix the cell, or exclude the row with a reason.",
  "workflow-schema": "Exclude the row with a reason, or correct the file and upload it again.",
  "duplicate-identity": "Keep one copy and exclude the others with a reason.",
  "cross-field": "Exclude the row with a reason, or correct the file and upload it again.",
};

export function intakeReadinessBlockers(session: IntakeSessionWire): string[] {
  const assigned = new Set([...session.bindings.map(row => row.targetFieldId), ...session.constants.map(row => row.targetFieldId)]);
  const missing = session.targets.filter(target => target.required && !assigned.has(target.targetFieldId));
  const blockers = missing.map(target => `${target.label} has no matched column`);
  if (session.headerRowIndex === null) blockers.push("no header row is chosen");
  if (session.validation.state === "none") blockers.push("rows have not been validated");
  else {
    if (session.validation.unresolvedRows.length > 0) blockers.push(plural(session.validation.unresolvedRows.length, "unresolved source row"));
    if (session.validation.validRows === 0) blockers.push("no valid rows");
  }
  return blockers;
}
