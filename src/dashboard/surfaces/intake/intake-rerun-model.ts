import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { changedFieldsText, parsedValueText } from "./intake-stage-model.js";

export type RerunRowChange = Readonly<{ key: string; change: "New" | "Changed" | "Not in this file"; sourceRow: number; value: string }>;

export type RerunStage =
  | Readonly<{ kind: "none" }>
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

export function rerunStage(session: IntakeSessionWire): RerunStage {
  if (session.rerun === undefined || session.state === "enqueued") return { kind: "none" };
  const { createdAt, diff } = session.rerun;
  if (diff.kind === "same-plan") return { kind: "same-plan", createdAt };
  const rowsOf = (change: RerunRowChange["change"], rows: ChangedDiff["added"]) => rows.map(row => ({
    key: `${change}:${row.itemId}`, change, sourceRow: row.sourceRow, value: parsedValueText(session, row.parsedInput),
  }));
  return {
    kind: "changed", createdAt, counts: rerunCounts(session, diff),
    alsoChanged: diff.changes.map(change => RERUN_AXIS_LABEL[change.what]).join(" · "),
    rows: [...rowsOf("New", diff.added), ...diff.changedInputs.map(row => ({
      key: `Changed:${row.itemId}`, change: "Changed" as const, sourceRow: row.sourceRow, value: changedFieldsText(session, row.beforeInput, row.afterInput),
    })), ...rowsOf("Not in this file", diff.removed)],
  };
}
