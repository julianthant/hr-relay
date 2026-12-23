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

export function useIntakeChoices(session: IntakeSessionWire | undefined) {
  const [confirmedReview, setConfirmedReview] = useState<string>();
  const [dryRun, setDryRun] = useState(false);
  const confirmKey = session?.reviewBinding === undefined ? undefined : `${session.reviewBinding}:${String(dryRun)}`;
  return {
    dryRun, setDryRun,
    confirmed: { checked: confirmKey !== undefined && confirmedReview === confirmKey, onChange: (next: boolean) => setConfirmedReview(next ? confirmKey : undefined) },
  };
}

export function startRunsLabel(validRows: number): string {
  if (!Number.isInteger(validRows) || validRows < 0) {
    throw new Error(`start-runs label requires a non-negative row count, received ${String(validRows)}`);
  }
  return `Start ${String(validRows)} ${validRows === 1 ? "run" : "runs"}`;
}

function columnBlockers(session: IntakeSessionWire): string[] {
  const assigned = new Set([...session.bindings.map(row => row.targetFieldId), ...session.constants.map(row => row.targetFieldId)]);
  const missing = session.targets.filter(target => target.required && !assigned.has(target.targetFieldId));
  const blockers = missing.map(target => `${target.label} has no matched column`);
  return session.headerRowIndex === null ? [...blockers, "no header row is chosen"] : blockers;
}

function rowBlockers({ validation }: IntakeSessionWire): string[] {
  if (validation.state === "none") return [];
  const unresolved = validation.unresolvedRows.length;
  return [...unresolved > 0 ? [`${plural(unresolved, "rejected row")} to fix or exclude`] : [], ...validation.validRows === 0 ? ["no valid rows"] : []];
}

export function intakeReadinessBlockers(session: IntakeSessionWire): string[] {
  return [...columnBlockers(session), ...session.validation.state === "none" ? [INTAKE_REVIEW_COPY.uncheckedBlocker] : rowBlockers(session)];
}

export function intakeBlockerLine(session: IntakeSessionWire, step: "columns" | "start"): string {
  const columns = columnBlockers(session);
  const rows = step === "columns" ? [] : rowBlockers(session);
  const [first = ""] = [...columns, ...rows];
  const count = columns.length + rows.length;
  if (count < 2) return `${first.slice(0, 1).toUpperCase()}${first.slice(1)}`;
  if (columns.length === 0) return `${first} in Rows`;
  if (rows.length > 0 || session.headerRowIndex === null) return `${String(count)} things to fix in Columns${rows.length > 0 ? " and Rows" : ""}`;
  return `${String(count)} required fields have no matched column${step === "columns" ? "" : ". Match them in Columns."}`;
}
