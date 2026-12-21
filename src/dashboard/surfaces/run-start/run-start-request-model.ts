import { useMemo } from "react";
import { LaunchModesSchema, type LaunchModes } from "../../../models/dashboard/bootstrap.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { StartPlanRequestSchema, type StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { InputRunSurface, TypedInputDraft, UploadRunSurface } from "../../../models/workflow/ingress.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { readLaunchVerificationPlan, type LaunchFinalCommand } from "./run-launch-recovery.js";
import { launchWorkbookReferences } from "./run-start-references.js";
import { previewRunInput, type RunInputPreview } from "./run-start-input-preview.js";
import { startRequestFingerprint, workflowById, type StartPriority } from "./run-start-model.js";
import { previewPdfRun, type usePdfRunInput } from "./run-start-pdfs.js";
import { rerunSubmission, rerunTypedSourceInput, retainedRerunDryRun } from "./run-start-rerun-model.js";
import type { useRunStartSpreadsheets, useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import type { OpenStepRow, stepEntries } from "./run-steps-model.js";
import { previewWorkbookRows } from "./run-workbook-rows-model.js";

type Spreadsheets = ReturnType<typeof useRunStartSpreadsheets>;
type SavedRows = ReturnType<typeof useRunStartWorkbookRows>;
type PdfInput = ReturnType<typeof usePdfRunInput>;

type RequestFingerprintInputs = Readonly<{
  draft: launchDraft.LaunchDraft;
  spreadsheets: Spreadsheets;
  savedRows: SavedRows;
  pdfInput: PdfInput;
  workflowId: string;
  typedValues: TypedInputDraft;
  customizeSteps: boolean;
  dryRun: boolean;
  captureBrowserScreenshots: boolean;
  selectedStepKeys: readonly string[];
  openRowDrafts: readonly Omit<OpenStepRow, "fold">[];
}>;

export function runStartRequestFingerprint(inputs: RequestFingerprintInputs, rerunSource: RerunLaunchSource | undefined) {
  const { draft, spreadsheets: { library, worksheetSources, checkPending, checkSelections }, savedRows: { rowIdentity, workbookRows, rowsToRun },
    pdfInput, workflowId, typedValues, customizeSteps, dryRun, captureBrowserScreenshots, selectedStepKeys } = inputs;
  const { text, browserMode, priority } = draft;
  const request = startRequestFingerprint({
    workflowId, text, dryRun, browserMode, captureBrowserScreenshots, priority, selectedStepKeys,
    stepOmissionDrafts: inputs.openRowDrafts.map(({ row, draft: rowDraft }) => ({ step: row.key, draft: rowDraft })),
  });
  if (draft.interruptedRerun) return JSON.stringify([rerunSource?.runId, rerunSource?.expectedVersion, request]);
  return launchDraft.launchRequestFingerprint({
    draft, rowIdentity, customizeSteps, typedValues, rerunSource,
    pdf: { draft: pdfInput.draft, picks: pdfInput.picks, loading: pdfInput.loading, error: pdfInput.error },
    workbookRows: { state: workbookRows.state, rows: rowsToRun.map(row => JSON.stringify([row.sheetId, row.rowId, row.key])) },
    library: { loading: library.catalogLoading, refreshing: library.catalogRefreshing, error: library.catalogError, compatibility: library.compatibility },
    spreadsheets: launchDraft.namedSpreadsheets(draft, library.catalog),
    worksheetSources,
    checks: { pending: checkPending, selections: checkSelections },
    request,
  });
}

type InputPreviewInputs = Readonly<{
  draft: launchDraft.LaunchDraft;
  savedRows: SavedRows;
  inputRun: RunStartWorkflow["inputRun"];
  typedValues: TypedInputDraft;
  snapshot: RerunValuesSnapshot | null;
  pdfSurface: UploadRunSurface | undefined;
  pdfInput: PdfInput;
}>;

const NO_PREVIEW: RunInputPreview = Object.freeze({ entries: [], submissions: [], problem: null });

function savedRowsPreview(value: RunInputPreview, hasReference: boolean, state: SavedRows["workbookRows"]["state"], error: string | null): RunInputPreview {
  if (!hasReference) return { ...value, submissions: [], problem: null };
  if (state === "ready") return value;
  const waiting = state === "loading" ? "Loading saved spreadsheet rows." : "Saved rows are unavailable. Refresh the spreadsheet.";
  return { ...value, submissions: [], problem: error ?? waiting };
}

function unchangedSourceInput(surface: InputRunSurface, snapshot: RerunValuesSnapshot | null, rerunSource: RerunLaunchSource | undefined) {
  if (snapshot === null || snapshot.source.runId !== rerunSource?.runId || snapshot.source.version !== rerunSource?.expectedVersion) return undefined;
  return rerunTypedSourceInput(surface.typedInput, snapshot.sourceInput);
}

export function useRunStartInputPreview(inputs: InputPreviewInputs, rerunSource: RerunLaunchSource | undefined) {
  const { draft: { interruptedRerun, sourceInputUnchanged, text }, savedRows: { rowCapability, rowReference, rowsToRun, workbookRows: { state, error } },
    inputRun, typedValues, snapshot, pdfSurface, pdfInput: { draft, picks } } = inputs;
  return useMemo(() => {
    if (interruptedRerun) return { ...NO_PREVIEW };
    if (pdfSurface !== undefined) return previewPdfRun(pdfSurface, draft, picks);
    if (inputRun.state !== "present") return { ...NO_PREVIEW };
    const { surface } = inputRun;
    if (rowCapability !== undefined) return savedRowsPreview(previewWorkbookRows(surface, rowsToRun, typedValues), rowReference !== undefined, state, error);
    return previewRunInput(surface, text, typedValues, sourceInputUnchanged ? unchangedSourceInput(surface, snapshot, rerunSource) : undefined);
  }, [interruptedRerun, inputRun, rowCapability, rowReference, rowsToRun, state, error, text, typedValues, snapshot, rerunSource, sourceInputUnchanged,
    pdfSurface, draft, picks]);
}

type PlanRequestFacts = {
  draft: launchDraft.LaunchDraft;
  spreadsheets: Spreadsheets;
  savedRows: SavedRows;
  workflowId: string;
  snapshot: RerunValuesSnapshot | null;
  acknowledgment: string | undefined;
  pdfSurface: UploadRunSurface | undefined;
  preview: RunInputPreview;
  selectedStepKeys: readonly string[];
  customizeSteps: boolean;
  openRows: readonly OpenStepRow[];
  stepOmissions: ReturnType<typeof stepEntries>;
  dryRun: boolean;
  captureBrowserScreenshots: boolean;
  priority: StartPriority;
};
type PlanValues = { submission: unknown; copiedFrom: readonly CopiedFrom[] } | null;
type CopiedFrom = Readonly<{ nodeId: string; fieldPath: string; targetFieldPath: string; targetStepKey?: string }>;

function planBase({ workflowId, dryRun, snapshot, draft: { browserMode }, captureBrowserScreenshots, priority, selectedStepKeys }: PlanRequestFacts) {
  return { workflowId, dryRun: retainedRerunDryRun(snapshot) ?? dryRun, browserMode, captureBrowserScreenshots, priority, selectedStepKeys };
}

function rerunBase({ source }: RerunValuesSnapshot, { selectedStepKeys, acknowledgment }: PlanRequestFacts, copied: Readonly<{ copiedFrom?: readonly CopiedFrom[] }>) {
  return { rerunSource: { runId: source.runId, expectedVersion: source.version, intent: "rerun", selectedStepKeys, ...copied },
    ...(acknowledgment === undefined ? {} : { warningAcknowledgment: acknowledgment }) };
}

function planValues({ snapshot, pdfSurface, preview }: Pick<PlanRequestFacts, "snapshot" | "pdfSurface" | "preview">, valueDrafts: launchDraft.LaunchDraft["valueDrafts"]): PlanValues {
  if (snapshot === null) return null;
  if (pdfSurface === undefined) return rerunSubmission(snapshot, preview.submissions[0] ?? {}, valueDrafts);
  return { submission: preview.submissions[0], copiedFrom: [] };
}

function hasInputMode(value: unknown, mode: string | undefined): boolean {
  return typeof value === "object" && value !== null && "mode" in value && value.mode === mode;
}

export function effectiveLaunchModes(modes: LaunchModes, facts: Pick<PlanRequestFacts, "draft" | "snapshot" | "preview" | "pdfSurface">): LaunchModes {
  if (modes.state !== "preview-only" || modes.liveInputMode === undefined) return modes;
  const { snapshot, preview, draft } = facts;
  const missingInputs = snapshot === null ? preview.submissions.length === 0 : preview.submissions.length !== 1;
  if (preview.problem !== null || !draft.interruptedRerun && missingInputs) return modes;
  try {
    const values = draft.interruptedRerun
      ? snapshot?.sourceInput.state === "available" ? [snapshot.sourceInput.value] : []
      : snapshot === null ? preview.submissions : [planValues(facts, draft.valueDrafts)?.submission];
    if (values.length > 0 && values.every(value => hasInputMode(value, modes.liveInputMode))) {
      return { state: "live", supportsDryRun: modes.supportsDryRun };
    }
  } catch { return modes; }
  return modes;
}

export type EffectiveMode = Readonly<{ modes: LaunchModes; planId: string | undefined }>;

export function retainedModeAllowed(workflows: readonly RunStartWorkflow[], workflowId: string, dryRun: boolean | undefined, effective?: LaunchModes): boolean {
  const parsed = LaunchModesSchema.safeParse(effective ?? workflowById(workflows, workflowId)?.launchModes);
  if (!parsed.success || parsed.data.state === "unverified") return false;
  if (parsed.data.state === "preview-only") return dryRun === true;
  return parsed.data.supportsDryRun || dryRun === false;
}
export function canReplay(workflows: readonly RunStartWorkflow[], recovery: LaunchFinalCommand | null, actorId: string): boolean | "unreadable" {
  if (recovery === null) return false;
  try {
    const plan = readLaunchVerificationPlan(window.sessionStorage, actorId);
    return retainedModeAllowed(workflows, recovery.target.workflowId, plan?.dryRun);
  } catch { return "unreadable"; }
}

function copiedOmissionSources(copiedOmissions: launchDraft.LaunchDraft["copiedOmissions"], snapshot: RerunValuesSnapshot | null, openStepKeys: ReadonlySet<string>): CopiedFrom[] {
  return Object.entries(copiedOmissions).flatMap(([index, copied]) => {
    const candidate = snapshot?.values[Number(index)];
    if (!copied || candidate?.state !== "available" || candidate.targetStepKey === undefined || !openStepKeys.has(candidate.targetStepKey)) return [];
    return [{ nodeId: candidate.nodeId, fieldPath: candidate.fieldPath, targetFieldPath: candidate.targetFieldPath, targetStepKey: candidate.targetStepKey }];
  });
}

function workbookReferencesOf(spreadsheets: Spreadsheets, { rowCapability, rowsToRun }: SavedRows, referenceSelections: launchDraft.LaunchDraft["referenceSelections"], count: number) {
  const { library, workbookCheck, requiredTypes, worksheetSources, checkSelections } = spreadsheets;
  if (!requiredTypes.length && !checkSelections.length) return {};
  return { workbookReferences: launchWorkbookReferences({ requiredTypes, catalog: library.catalog, selections: referenceSelections, submissionCount: count,
    eligibleSources: [...worksheetSources, ...checkSelections],
    selectedRows: rowCapability !== undefined ? { typeId: rowCapability.typeId, rows: rowsToRun } : undefined,
    checks: workbookCheck === undefined ? undefined : { typeId: workbookCheck.id, picks: checkSelections } }) };
}

export function runStartPlanRequest(facts: PlanRequestFacts): () => StartPlanRequest {
  const { draft, snapshot, preview: { submissions }, openRows, stepOmissions } = facts;
  const openStepKeys = new Set(openRows.flatMap(({ row }) => row.stepKey === undefined ? [] : [row.stepKey]));
  return () => {
    if (snapshot?.retainedSteps !== undefined) return StartPlanRequestSchema.parse({ ...planBase(facts), submissions: [], ...rerunBase(snapshot, facts, {}) });
    const values = planValues(facts, draft.valueDrafts);
    const copiedFrom = [...(values?.copiedFrom ?? []), ...copiedOmissionSources(draft.copiedOmissions, snapshot, openStepKeys)];
    return StartPlanRequestSchema.parse({
      ...planBase(facts),
      submissions: values === null ? submissions : [values.submission],
      ...(snapshot === null ? {} : rerunBase(snapshot, facts, { copiedFrom })),
      ...workbookReferencesOf(facts.spreadsheets, facts.savedRows, draft.referenceSelections, values === null ? submissions.length : 1),
      ...(facts.customizeSteps && stepOmissions !== null && stepOmissions.length > 0 ? { stepOmissions } : {}),
    });
  };
}
