import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { changedFields, parsedValueText, type ChangedField } from "./intake-stage-model.js";

export type RerunRowChange = Readonly<{ key: string; change: "New" | "Changed" | "Not in this file"; sourceRow: number; value: string; fields: readonly ChangedField[] }>;

export type RerunStage =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "not-compared" }>
  | Readonly<{ kind: "same-plan"; createdAt: string }>
  | Readonly<{
    kind: "changed";
    createdAt: string;
    counts: string;
    alsoChanged: string;
    rows: readonly RerunRowChange[];
  }>;

type ChangedDiff = Extract<NonNullable<IntakeSessionWire["rerun"]>["diff"], { kind: "changed" }>;

const RERUN_AXIS_LABEL: Record<ChangedDiff["changes"][number]["what"], string> = {
  "source-artifact": "File",
  mapping: "Columns",
  "intake-projection": "Workflow fields",
  "workflow-contract": "Workflow",
  "canonical-input-schema": "Workflow input",
};

function rerunCounts(session: IntakeSessionWire, diff: ChangedDiff): string {
  const unchanged = session.validation.state === "validated"
    ? [`${String(session.validation.validRows - diff.added.length - diff.changedInputs.length)} unchanged`] : [];
  return [`${String(diff.added.length)} new`, `${String(diff.changedInputs.length)} changed`,
    `${String(diff.removed.length)} not in this file`, ...unchanged].join(" · ");
}

function changedRows(session: IntakeSessionWire, diff: ChangedDiff): readonly RerunRowChange[] {
  return diff.changedInputs.map(row => {
    const fields = changedFields(session, row.beforeInput, row.afterInput);
    return {
      key: `Changed:${row.itemId}`, change: "Changed", sourceRow: row.sourceRow,
      value: fields.length === 0 ? "Input outside the listed fields" : "", fields,
    };
  });
}

export function rerunStage(session: IntakeSessionWire): RerunStage {
  if (session.state === "enqueued" || session.state === "discarded") return { kind: "none" };
  if (session.rerun === undefined) return { kind: "not-compared" };
  const { createdAt, diff } = session.rerun;
  if (diff.kind === "same-plan") return { kind: "same-plan", createdAt };
  const rowsOf = (change: RerunRowChange["change"], rows: ChangedDiff["added"]) => rows.map(row => ({
    key: `${change}:${row.itemId}`, change, sourceRow: row.sourceRow, value: parsedValueText(session, row.parsedInput), fields: [],
  }));
  return {
    kind: "changed", createdAt, counts: rerunCounts(session, diff),
    alsoChanged: diff.changes.map(change => RERUN_AXIS_LABEL[change.what]).join(" · "),
    rows: [...rowsOf("New", diff.added), ...changedRows(session, diff), ...rowsOf("Not in this file", diff.removed)],
  };
}
