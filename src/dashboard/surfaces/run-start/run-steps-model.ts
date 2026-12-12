import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { StartRowKind, StartRowLockReason, StartRowOff, StepOmissionField, StepOmissionForm, StepOmissionInput } from "../../../models/workflow/step-omission.js";
import type { BrowserSystemId } from "../shared/status/system-chip-model.js";
import { servedStepRow, stepOnlyRows, stepRowContext } from "./run-steps-rows.js";
import { foldStepOmissionFacts, type StepOmissionFactsFold, type StepOmissionFactValue } from "./run-start-omission-fold.js";
import { type StepOmissionDraft, type StepOmissionFactDraft, type StepOmissionStepView } from "./run-start-omission-model.js";

type ServedRow = NonNullable<WorkflowStartWire["rows"]>[number];

export type StartStep = Readonly<{
  key: string;
  label: string;
  includedByDefault: boolean;
  systems?: readonly BrowserSystemId[];
  control:
    | { state: "selectable"; inputField: string }
    | { state: "omittable"; form: StepOmissionForm; forces: readonly string[]; stop?: string }
    | { state: "required"; reason: string };
}>;

export interface StepRowSource {
  readonly steps: readonly StartStep[];
  readonly rows?: readonly ServedRow[] | undefined;
}

export interface StepRow {
  readonly key: string;
  readonly label: string;
  readonly kind: StartRowKind;
  readonly off?: StartRowOff;
  readonly stop?: string;
  readonly requiresStep?: string;
  readonly startWithValuesAlone?: true;
  readonly lockReason?: StartRowLockReason;
  readonly note: string | undefined;
  readonly stepKey?: string;
  readonly child?: Readonly<{ workflow: string; step: string }>;
  readonly form?: StepOmissionForm;
  readonly includedByDefault: boolean;
  readonly forces: readonly string[];
  readonly selectable: boolean;
  readonly members: readonly Readonly<{ workflow?: string; step: string; nodes?: readonly string[] }>[];
}

export function startRowsOf(source: StepRowSource): readonly StepRow[] {
  const context = stepRowContext(source);
  const rows = source.rows;
  if (rows === undefined) return stepOnlyRows(source, context);
  return rows.map(row => servedStepRow(row, rows, context));
}

export function childStepViews(rows: readonly StepRow[]): readonly StepOmissionStepView[] {
  return rows.flatMap((row): StepOmissionStepView[] => row.child !== undefined && row.kind === "switch" && row.form !== undefined
    ? [{ key: row.key, label: row.label, control: { state: "omittable", form: row.form, forces: row.forces } }]
    : []);
}

export type ManualRows = readonly string[];

export function retainedRowSteps(row: StepRow, snapshot: RerunValuesSnapshot) {
  const retained = row.members.map(({ workflow, step }) => {
    const match = workflow === undefined ? snapshot.retainedSteps?.find(candidate => candidate.key === step) : undefined;
    return match;
  });
  return retained.every(step => step !== undefined) ? retained : [];
}

export function rowIncluded(row: StepRow, selectedStepKeys: readonly string[], manualRows: ManualRows, snapshot?: RerunValuesSnapshot | null): boolean {
  if (snapshot?.retainedSteps !== undefined) {
    const retained = retainedRowSteps(row, snapshot);
    if (retained.length > 0) return retained.some(({ key }) => selectedStepKeys.includes(key));
    if (row.members.every(member => member.workflow !== undefined)) return sourceBadge(row, snapshot) !== "completed";
  }
  if (row.requiresStep !== undefined && !selectedStepKeys.includes(row.requiresStep)) return false;
  if (row.kind !== "switch") return true;
  return row.stepKey === undefined ? !manualRows.includes(row.key) : selectedStepKeys.includes(row.stepKey);
}

export function rowFieldsOpen(row: StepRow, selectedStepKeys: readonly string[], manualRows: ManualRows): boolean {
  if (row.form === undefined || row.requiresStep !== undefined && !selectedStepKeys.includes(row.requiresStep)) return false;
  return row.kind === "switch" ? !rowIncluded(row, selectedStepKeys, manualRows) : manualRows.includes(row.key);
}

export function includedRowCount(rows: readonly StepRow[], selectedStepKeys: readonly string[], manualRows: ManualRows, snapshot?: RerunValuesSnapshot | null): number {
  return rows.filter(row => rowIncluded(row, selectedStepKeys, manualRows, snapshot)).length;
}

export function lastIncludedSwitch(row: StepRow, rows: readonly StepRow[], selectedStepKeys: readonly string[], manualRows: ManualRows): boolean {
  return row.kind === "switch" && row.stop === undefined && row.startWithValuesAlone !== true
    && rowIncluded(row, selectedStepKeys, manualRows) && includedRowCount(rows, selectedStepKeys, manualRows) === 1;
}

export interface OpenStepRow {
  readonly row: StepRow;
  readonly form: StepOmissionForm;
  readonly draft: StepOmissionDraft;
  readonly fold: StepOmissionFactsFold;
}

export type StepEntry = Readonly<{ step: string; workflow?: string; facts: Readonly<Record<string, StepOmissionFactValue>> }>;

export function stepEntries(open: readonly OpenStepRow[]): readonly StepEntry[] | null {
  const entries: StepEntry[] = [];
  const stopped = new Set<string>();
  for (const { row, fold } of open) {
    if (fold.state !== "facts") return null;
    const target = row.child ?? (row.stepKey === undefined ? undefined : { step: row.stepKey });
    if (target === undefined) throw new Error(`row "${row.key}" opened typed fields but names no step to file them under`);
    if (row.stop !== undefined) {
      if (stopped.has(target.step)) continue;
      stopped.add(target.step);
    }
    entries.push({ ...("workflow" in target ? { workflow: target.workflow } : {}), step: target.step, facts: fold.facts });
  }
  return Object.freeze(entries);
}

export function inSentence(label: string): string {
  const [first = "", ...rest] = label.split(" ");
  return [/^[A-Z0-9-]{2,}$/u.test(first) ? first : first.charAt(0).toLowerCase() + first.slice(1), ...rest].join(" ");
}

const blank = (value: string | boolean | undefined): boolean => value === undefined || typeof value === "string" && value.trim() === "";

function failureText(field: StepOmissionField, row: StepRow, draft: StepOmissionDraft, message: string): string {
  const value = draft[field.key];
  if (blank(value)) return field.kind === "enum" ? `Choose ${inSentence(field.label)} for ${inSentence(row.label)}.` : `Enter ${inSentence(field.label)} for ${inSentence(row.label)}.`;
  if (field.kind === "us-date" || field.kind === "iso-date") return `${field.label} must be a valid date in MM/DD/YYYY format.`;
  if (field.kind === "eid") return `${field.label} must start with 10 and contain eight digits.`;
  if (field.kind === "enum") return `Choose ${inSentence(field.label)} for ${inSentence(row.label)}.`;
  return `${field.label}: ${message.replace(/^./u, letter => letter.toLowerCase())}`.replace(/\.?$/u, ".");
}

export interface StepsFailure { readonly text: string; readonly rowKey: string; readonly fieldKey: string }

export function firstStepsFailure(open: readonly OpenStepRow[]): StepsFailure | null {
  for (const { row, form, draft, fold } of open) {
    if (fold.state !== "invalid") continue;
    const field = form.fields.find(candidate => candidate.key in fold.errors);
    if (field !== undefined) return { text: failureText(field, row, draft, fold.errors[field.key] ?? ""), rowKey: row.key, fieldKey: field.key };
  }
  return null;
}

export type SourceBadge = "completed" | "skipped" | "failed" | "cancelled" | "interrupted" | "not-started";

function rowSourceNodes(row: StepRow, snapshot: RerunValuesSnapshot) {
  return row.members.flatMap(member => {
    const steps = member.workflow === undefined ? snapshot.steps : snapshot.children?.find(child => child.workflow === member.workflow)?.steps ?? [];
    const step = steps.find(candidate => candidate.key === member.step);
    return step === undefined ? [] : step.nodes.filter(node => member.nodes === undefined || member.nodes.includes(node.nodeId));
  });
}

function isSettledManualOmission(nodes: ReturnType<typeof rowSourceNodes>): boolean {
  const manuallyOmitted = (node: (typeof nodes)[number]) => node.reason === "step-omitted" || node.reason === "operator-asserted";
  return nodes.some(manuallyOmitted) && nodes.every(node => node.state === "completed" || manuallyOmitted(node));
}

export function preselectionBadge(row: StepRow, snapshot: RerunValuesSnapshot): Exclude<SourceBadge, "cancelled" | "interrupted"> | undefined {
  const nodes = rowSourceNodes(row, snapshot);
  if (nodes.length === 0) return undefined;
  if (nodes.some(node => node.state === "failed")) return "failed";
  if (isSettledManualOmission(nodes)) return "skipped";
  return nodes.every(node => node.state === "completed" && node.reason !== "condition-skipped" && node.reason !== "completed-execution")
    ? "completed" : "not-started";
}

export function sourceBadge(row: StepRow, snapshot: RerunValuesSnapshot): SourceBadge | undefined {
  const nodes = rowSourceNodes(row, snapshot);
  if (nodes.length === 0) return undefined;
  if (nodes.some(node => node.state === "failed")) return "failed";
  if (isSettledManualOmission(nodes)) return "skipped";
  if (nodes.every(node => node.state === "completed")) return "completed";
  const { outcome } = snapshot.source;
  if ((outcome === "cancelled" || outcome === "interrupted") && nodes.some(node => node.reason === "incomplete-execution")) return outcome;
  return "not-started";
}

export function sourceTypedFacts(row: StepRow, snapshot: RerunValuesSnapshot): Readonly<Record<string, unknown>> | undefined {
  const target = row.child ?? (row.stepKey === undefined ? undefined : { workflow: undefined, step: row.stepKey });
  if (target === undefined) return undefined;
  return snapshot.typed?.find(entry => entry.step === target.step && entry.workflow === target.workflow)?.facts;
}

export function rowOpenFold(row: StepRow, form: StepOmissionForm, draft: StepOmissionDraft, input?: StepOmissionInput): OpenStepRow {
  return { row, form, draft, fold: foldStepOmissionFacts(form, draft, input) };
}

export function factDraft(field: StepOmissionField, value: unknown): StepOmissionFactDraft {
  if (field.kind === "boolean") return value === true;
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(String).join("\n");
  const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
  const iso = field.kind === "iso-date" ? /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text) : null;
  return iso === null ? text : `${iso[2]}/${iso[3]}/${iso[1]}`;
}
