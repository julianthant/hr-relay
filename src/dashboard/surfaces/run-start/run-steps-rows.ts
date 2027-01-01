import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { StartRowLockReason } from "../../../models/workflow/step-omission.js";
import { SYSTEM_NAME } from "../../../models/dashboard/status-vocabulary.js";
import type { BrowserSystemId } from "../shared/status/system-chip-model.js";
import type { StepRow, StepRowSource } from "./run-steps-model.js";

type ServedRow = NonNullable<WorkflowStartWire["rows"]>[number];
type RowContext = ReturnType<typeof stepRowContext>;
type ServedRowFacts = Readonly<{
  row: ServedRow;
  rows: readonly ServedRow[];
  own: string | undefined;
  forces: readonly string[];
  workflow: string | undefined;
  childRows: readonly ServedRow[] | undefined;
}>;

const LOCK_NOTE: Readonly<Record<StartRowLockReason, string>> = {
  "form-action": "Form action · required",
  approval: "Approval required",
  "bound-read": "Required",
  "guard-read": "Required",
};

export const LOCK_REASON: Partial<Record<StartRowLockReason, string>> = {
  "bound-read": "A later step uses what it finds",
  "guard-read": "It guards a live step",
};

function systemNote(systems: readonly BrowserSystemId[] | undefined): string | undefined {
  return systems === undefined || systems.length === 0 ? undefined : systems.map(system => SYSTEM_NAME[system]).join(" · ");
}

export function stepRowContext(source: StepRowSource) {
  const stepOf = (key: string) => source.steps.find(step => step.key === key);
  const labelOf = (key: string) => source.rows?.find(row => row.target?.workflow === undefined && row.target?.step === key)?.label ?? stepOf(key)?.label ?? key;
  const forced = (key: string) => { const control = stepOf(key)?.control; return control?.state !== "omittable" || control.form.fields.length > 0; };
  const forcesNote = (forces: readonly string[]) => forces.some(forced) ? `Also omits: ${forces.filter(forced).map(labelOf).join(", ")}` : undefined;
  return { stepOf, labelOf, forcesNote };
}

export function stepOnlyRows(source: StepRowSource, { forcesNote }: RowContext): StepRow[] {
  return source.steps.map((step): StepRow => {
    const control = step.control;
    const systems = systemNote(step.systems);
    const common = { key: step.key, label: step.label, stepKey: step.key, includedByDefault: step.includedByDefault, members: [{ step: step.key }] } as const;
    if (control.state === "required") return { ...common, kind: "locked", note: systems ?? "Automatic", forces: [], selectable: false };
    return control.state === "omittable"
      ? { ...common, kind: "switch", note: forcesNote(control.forces) ?? systems, form: control.form, forces: control.forces, selectable: false }
      : { ...common, kind: "switch", note: systems, forces: [], selectable: true };
  });
}

function rowSkipsOther(other: ServedRow, { row, own, forces }: ServedRowFacts): boolean {
  if (other.key === row.key) return false;
  const targeted = other.target?.workflow === undefined && other.target?.step !== undefined && (other.target.step === own || forces.includes(other.target.step));
  return targeted || other.requiresStep !== undefined && (other.requiresStep === own || forces.includes(other.requiresStep));
}

function skippedRowLabels(facts: ServedRowFacts, { labelOf }: RowContext): string[] {
  const { row, rows, forces, workflow, childRows } = facts;
  if (row.stop !== undefined) return rows.filter(other => rowSkipsOther(other, facts)).map(other => other.label);
  return forces.map(key => workflow === undefined ? labelOf(key) : childRows?.find(other => other.key === key)?.label ?? key);
}

function servedRowNote(facts: ServedRowFacts, context: RowContext): string | undefined {
  const { row, forces } = facts;
  const systems = systemNote([...new Set(row.members.flatMap(member => member.workflow === undefined ? context.stepOf(member.step)?.systems ?? [] : []))]);
  if (row.kind !== "switch") return row.lockReason === undefined ? systems ?? "Automatic" : LOCK_NOTE[row.lockReason];
  const skipped = skippedRowLabels(facts, context);
  const cascadeNote = row.off !== undefined && skipped.length > 0 ? `Also skips: ${skipped.join(", ")}` : context.forcesNote(forces);
  return cascadeNote ?? systems;
}

function servedRowExtras(row: ServedRow, own: string | undefined) {
  return {
    ...(row.off === undefined ? {} : { off: row.off }),
    ...(row.stop === undefined ? {} : { stop: row.stop }),
    ...(row.requiresStep === undefined ? {} : { requiresStep: row.requiresStep }),
    ...(row.startWithValuesAlone === undefined ? {} : { startWithValuesAlone: row.startWithValuesAlone }),
    ...(row.lockReason === undefined ? {} : { lockReason: row.lockReason }),
    ...(own === undefined ? {} : { stepKey: own }),
    ...(row.target?.workflow === undefined ? {} : { child: { workflow: row.target.workflow, step: row.target.step } }),
    ...(row.manual === undefined ? {} : { form: row.manual.form }),
  };
}

export function servedStepRow(row: ServedRow, rows: readonly ServedRow[], context: RowContext): StepRow {
  const own = row.target !== undefined && row.target.workflow === undefined ? row.target.step : undefined;
  const workflow = row.target?.workflow;
  const childRows = workflow === undefined ? undefined : rows.filter(other => other.target?.workflow === workflow);
  const forces = (row.manual?.forces ?? []).map(step => workflow === undefined ? step : childRows?.find(other => other.target?.step === step)?.key ?? step);
  const note = servedRowNote({ row, rows, own, forces, workflow, childRows }, context);
  return {
    key: row.key, label: row.label, kind: row.kind, note, includedByDefault: row.includedByDefault, forces, selectable: row.selection !== undefined,
    members: row.members.map(({ workflow: member, step, nodes }) => ({ step, ...(member === undefined ? {} : { workflow: member }), ...(nodes === undefined ? {} : { nodes }) })),
    ...servedRowExtras(row, own),
  };
}
