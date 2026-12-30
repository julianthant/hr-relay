import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { TypedInputDraft } from "../../../models/workflow/ingress.js";
import type { RunStartWorkflow } from "./run-start.js";
import type { RerunValueDraft } from "./run-start-rerun-model.js";
import { changeTypedInput, typedInputDefaults, typedDateControls, usDateText } from "./run-start-typed-draft.js";
import type { StepOmissionDraft } from "./run-start-omission-model.js";
import type { BrowserMode, StartPriority } from "./run-start-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import type { PdfRunDraft, PdfRunPicks } from "./run-start-pdfs.js";
import type { ManualRows } from "./run-steps-model.js";

export type ReferenceSelection = Readonly<{ libraryId: string; sheetIds: readonly string[] }>;
type WorksheetSource = Readonly<{ libraryId: string; version: number; sheetId: string }>;
export type CheckPick = Readonly<{ sheetIds: readonly string[] }>;
export type ReferenceDraft = Readonly<{ libraryId: string }>;

export type LaunchDraft = Readonly<{
  text: string;
  typed: Readonly<{ workflowId: string; draft: TypedInputDraft }>;
  sourceInputUnchanged: boolean;
  interruptedRerun?: true;
  stepSelection?: Readonly<{ workflowId: string; keys: readonly string[] }>;
  stepDrafts: Readonly<Record<string, StepOmissionDraft>>;
  manualRows: ManualRows;
  priority: StartPriority | undefined;
  dryRunRequested: boolean;
  browserMode: BrowserMode;
  referenceSelections: Readonly<Record<string, ReferenceSelection>>;
  referenceDrafts: Readonly<Record<string, ReferenceDraft>>;
  checkPicks: Readonly<Record<string, CheckPick>>;
  launchFields: Readonly<Record<string, string>>;
  valueDrafts: Readonly<Record<number, RerunValueDraft>>;
  copiedOmissions: Readonly<Record<number, boolean>>;
}>;

const NO_TYPED_DRAFT: TypedInputDraft = {};

export const typedDeclarationOf = (workflow: RunStartWorkflow | undefined) =>
  workflow?.inputRun.state === "present" ? workflow.inputRun.surface.typedInput : undefined;

const typedDefaultsOf = (workflow: RunStartWorkflow | undefined, today: string | undefined): TypedInputDraft => {
  const declaration = typedDeclarationOf(workflow);
  if (declaration === undefined) return {};
  const defaults = typedInputDefaults(declaration, declaration.initialMode ?? declaration.modes[0]?.value ?? null);
  const day = today === undefined ? undefined : usDateText(today);
  return day === undefined ? defaults : { ...defaults, ...Object.fromEntries(typedDateControls(declaration, String(defaults[declaration.modeField] ?? declaration.initialMode)).filter(control => control.required).map(control => [control.field, day])) };
};

const defaultStepKeys = (workflow: RunStartWorkflow | undefined): string[] =>
  workflow?.steps.filter(({ includedByDefault }) => includedByDefault).map(({ key }) => key) ?? [];

export const withSteps = (draft: LaunchDraft, workflowId: string, keys: readonly string[]): LaunchDraft => ({ ...draft, stepSelection: { workflowId, keys } });

export type LaunchRequestInputs = Readonly<{
  draft: LaunchDraft;
  rowIdentity: string;
  customizeSteps: boolean;
  typedValues: TypedInputDraft;
  rerunSource: RerunLaunchSource | undefined;
  pdf: Readonly<{ draft: PdfRunDraft | null; picks: PdfRunPicks; loading: boolean; error: string | null }>;
  workbookRows: Readonly<{ state: string; rows: readonly string[] }>;
  library: Readonly<{ loading: boolean; refreshing: boolean; error: string | null; compatibility: unknown }>;
  spreadsheets: ReturnType<typeof namedSpreadsheets>;
  worksheetSources: readonly WorksheetSource[];
  checks: Readonly<{ pending: boolean; selections: readonly WorksheetSource[] }>;
  request: string;
}>;

export function namedSpreadsheets(draft: LaunchDraft, catalog: readonly Readonly<{ libraryId: string; version: number; state: Readonly<{ revision: number }> }>[]) {
  const named = new Set([...[draft.referenceSelections, draft.referenceDrafts].flatMap(picks => Object.values(picks).map(pick => pick.libraryId)), ...Object.keys(draft.checkPicks)]);
  return catalog.filter(entry => named.has(entry.libraryId)).map(entry => [entry.libraryId, entry.version, entry.state.revision] as const);
}

export function launchRequestFingerprint(inputs: LaunchRequestInputs): string {
  return canonicalJsonStringify(JSON.parse(JSON.stringify(inputs)));
}

function previewDefault(workflow: RunStartWorkflow | undefined, mode: unknown) {
  const modes = workflow?.launchModes;
  return modes?.state === "preview-only" && (modes.liveInputMode === undefined || modes.liveInputMode !== mode);
}

export function freshLaunchDraft(workflow: RunStartWorkflow | undefined, today?: string): LaunchDraft {
  const draft = typedDefaultsOf(workflow, today);
  return {
    text: "", typed: { workflowId: workflow?.workflowId ?? "", draft }, sourceInputUnchanged: false,
    interruptedRerun: undefined, stepSelection: undefined, stepDrafts: {}, manualRows: [],
    priority: undefined, dryRunRequested: previewDefault(workflow, draft.mode), browserMode: "headed",
    referenceSelections: {}, referenceDrafts: {}, checkPicks: {}, launchFields: {},
    valueDrafts: {}, copiedOmissions: {},
  };
}

export function typedDraftOf(draft: LaunchDraft, workflowId: string, workflow?: RunStartWorkflow, today?: string): TypedInputDraft {
  if (draft.typed.workflowId === workflowId) return draft.typed.draft;
  return workflow?.workflowId === workflowId ? typedDefaultsOf(workflow, today) : NO_TYPED_DRAFT;
}

export function selectedStepKeys(draft: LaunchDraft, workflow: RunStartWorkflow | undefined): readonly string[] {
  return draft.stepSelection !== undefined && draft.stepSelection.workflowId === workflow?.workflowId
    ? draft.stepSelection.keys : defaultStepKeys(workflow);
}

export function changeWorkflow(draft: LaunchDraft, workflow: RunStartWorkflow | undefined, today?: string): LaunchDraft {
  return { ...freshLaunchDraft(workflow, today), referenceDrafts: draft.referenceDrafts, valueDrafts: draft.valueDrafts, copiedOmissions: draft.copiedOmissions };
}

export function changeTypedValue(draft: LaunchDraft, workflow: RunStartWorkflow, field: string, value: string | boolean): LaunchDraft {
  const declaration = typedDeclarationOf(workflow);
  if (declaration === undefined) return draft;
  const values = typedDraftOf(draft, workflow.workflowId, workflow);
  const next = changeTypedInput(declaration, values, field, value);
  const current = selectedStepKeys(draft, workflow);
  const keys = workflow.steps.filter(step => step.control.state !== "selectable"
    ? current.includes(step.key) : next[step.control.inputField] === true).map(step => step.key);
  const dryRunRequested = field === declaration.modeField && workflow.launchModes.state === "preview-only"
    ? previewDefault(workflow, value) : draft.dryRunRequested;
  return withSteps({ ...draft, dryRunRequested, typed: { workflowId: workflow.workflowId, draft: next },
    sourceInputUnchanged: field === declaration.modeField ? false : draft.sourceInputUnchanged }, workflow.workflowId, keys);
}

export function enterCustomization(draft: LaunchDraft, workflow: RunStartWorkflow | undefined): LaunchDraft {
  return workflow === undefined ? draft : withSteps(draft, workflow.workflowId, defaultStepKeys(workflow));
}

export function leaveCustomization(draft: LaunchDraft, workflow: RunStartWorkflow | undefined): LaunchDraft {
  return { ...enterCustomization(draft, workflow), stepDrafts: {}, manualRows: [] };
}
