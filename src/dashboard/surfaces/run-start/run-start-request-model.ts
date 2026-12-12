import { useMemo } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { StartPlanRequestSchema, type StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { InputRunSurface, TypedInputDraft, UploadRunSurface } from "../../../models/workflow/ingress.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { launchWorkbookReferences } from "./run-start-references.js";
import { previewRunInput, type RunInputPreview } from "./run-start-input-preview.js";
import { startRequestFingerprint, type StartPriority } from "./run-start-model.js";
import { previewPdfRun, type usePdfRunInput } from "./run-start-pdfs.js";
import { rerunSubmission, rerunTypedSourceInput } from "./run-start-rerun-model.js";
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
  rerunSource: RerunLaunchSource | undefined;
  workflowId: string;
  typedValues: TypedInputDraft;
  customizeSteps: boolean;
  dryRun: boolean;
  captureBrowserScreenshots: boolean;
  selectedStepKeys: readonly string[];
  openRows: readonly Omit<OpenStepRow, "fold">[];
}>;

export function runStartRequestFingerprint(inputs: RequestFingerprintInputs) {
  const { draft, spreadsheets: { library, worksheetSources, checkPending, checkSelections }, savedRows: { rowIdentity, workbookRows, rowsToRun },
    pdfInput, rerunSource, workflowId, typedValues, customizeSteps, dryRun, captureBrowserScreenshots, selectedStepKeys, openRows } = inputs;
  const { text, browserMode, priority: priorityChoice } = draft;
  const request = startRequestFingerprint({
    workflowId, text, dryRun, browserMode, captureBrowserScreenshots, priority: priorityChoice, selectedStepKeys,
    stepOmissionDrafts: openRows.map(({ row, draft: rowDraft }) => ({ step: row.key, draft: rowDraft })),
  });
  if (draft.interruptedRerun) return JSON.stringify([rerunSource?.runId, rerunSource?.expectedVersion, request]);
  return launchDraft.launchRequestFingerprint({
    draft, rowIdentity, customizeSteps, typedValues, rerunSource,
    pdf: { draft: pdfInput.draft, picks: pdfInput.picks, loading: pdfInput.loading, error: pdfInput.error },
    workbookRows: { state: workbookRows.state, rows: rowsToRun.map(row => JSON.stringify([row.sheetId, row.rowId])) },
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
  rerunSource: RerunLaunchSource | undefined;
  pdfSurface: UploadRunSurface | undefined;
  pdfInput: PdfInput;
}>;

const NO_PREVIEW: RunInputPreview = Object.freeze({ entries: [], submissions: [], problem: null });

type PreviewFacts = Readonly<{
  interruptedRerun: launchDraft.LaunchDraft["interruptedRerun"];
  sourceInputUnchanged: boolean;
  text: string;
  rowCapability: SavedRows["rowCapability"];
  rowReference: SavedRows["rowReference"];
  rowsToRun: SavedRows["rowsToRun"];
  rowsState: SavedRows["workbookRows"]["state"];
  rowsError: SavedRows["workbookRows"]["error"];
  inputRun: RunStartWorkflow["inputRun"];
  typedValues: TypedInputDraft;
  snapshot: RerunValuesSnapshot | null;
  rerunSource: RerunLaunchSource | undefined;
  pdfSurface: UploadRunSurface | undefined;
  pdfDraft: PdfInput["draft"];
  pdfPicks: PdfInput["picks"];
}>;

function savedRowsPreview(surface: InputRunSurface, { rowReference, rowsToRun, rowsState, rowsError, typedValues }: PreviewFacts): RunInputPreview {
  const value = previewWorkbookRows(surface, rowsToRun, typedValues);
  if (rowReference === undefined) return { ...value, submissions: [], problem: null };
  if (rowsState === "ready") return value;
  const waiting = rowsState === "loading" ? "Loading saved spreadsheet rows." : "Saved rows are unavailable. Refresh the spreadsheet.";
  return { ...value, submissions: [], problem: rowsError ?? waiting };
}

function unchangedSourceInput(surface: InputRunSurface, { sourceInputUnchanged, snapshot, rerunSource }: PreviewFacts) {
  if (!sourceInputUnchanged || snapshot === null) return undefined;
  if (snapshot.source.runId !== rerunSource?.runId || snapshot.source.version !== rerunSource?.expectedVersion) return undefined;
  return rerunTypedSourceInput(surface.typedInput, snapshot.sourceInput);
}

function inputPreview(facts: PreviewFacts): RunInputPreview {
  const { interruptedRerun, inputRun, pdfSurface } = facts;
  if (interruptedRerun) return { ...NO_PREVIEW };
  if (pdfSurface !== undefined) return previewPdfRun(pdfSurface, facts.pdfDraft, facts.pdfPicks);
  if (inputRun.state !== "present") return { ...NO_PREVIEW };
  if (facts.rowCapability !== undefined) return savedRowsPreview(inputRun.surface, facts);
  return previewRunInput(inputRun.surface, facts.text, facts.typedValues, unchangedSourceInput(inputRun.surface, facts));
}

export function useRunStartInputPreview(inputs: InputPreviewInputs) {
  const { draft: { interruptedRerun, sourceInputUnchanged, text }, savedRows: { rowCapability, rowReference, rowsToRun, workbookRows },
    inputRun, typedValues, snapshot, rerunSource, pdfSurface, pdfInput } = inputs;
  const { state: rowsState, error: rowsError } = workbookRows;
  const { draft: pdfDraft, picks: pdfPicks } = pdfInput;
  return useMemo(() => inputPreview({ interruptedRerun, sourceInputUnchanged, text, rowCapability, rowReference, rowsToRun, rowsState, rowsError,
    inputRun, typedValues, snapshot, rerunSource, pdfSurface, pdfDraft, pdfPicks }),
  [interruptedRerun, inputRun, rowCapability, rowReference, rowsToRun, rowsState, rowsError, text, typedValues, snapshot, rerunSource, sourceInputUnchanged, pdfSurface, pdfDraft, pdfPicks]);
}

type PlanRequestFacts = {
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

function acknowledged(acknowledgment: string | undefined) {
  return acknowledgment === undefined ? {} : { warningAcknowledgment: acknowledgment };
}

function retainedPlanRequest(snapshot: RerunValuesSnapshot, browserMode: launchDraft.LaunchDraft["browserMode"], facts: PlanRequestFacts): StartPlanRequest {
  const { workflowId, dryRun, captureBrowserScreenshots, priority, selectedStepKeys, acknowledgment } = facts;
  return StartPlanRequestSchema.parse({
    workflowId, submissions: [], dryRun, browserMode, captureBrowserScreenshots, priority, selectedStepKeys,
    rerunSource: { runId: snapshot.source.runId, expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys },
    ...acknowledged(acknowledgment),
  });
}

function planValues({ snapshot, pdfSurface, preview }: PlanRequestFacts, valueDrafts: launchDraft.LaunchDraft["valueDrafts"]): PlanValues {
  if (snapshot === null) return null;
  if (pdfSurface === undefined) return rerunSubmission(snapshot, preview.submissions[0] ?? {}, valueDrafts);
  return { submission: preview.submissions[0], copiedFrom: [] };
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

export function runStartPlanRequest(draft: launchDraft.LaunchDraft, spreadsheets: Spreadsheets, savedRows: SavedRows, facts: PlanRequestFacts): () => StartPlanRequest {
  const { referenceSelections, valueDrafts, copiedOmissions, browserMode } = draft;
  const { workflowId, snapshot, acknowledgment, preview, selectedStepKeys, customizeSteps, openRows, stepOmissions, dryRun, captureBrowserScreenshots, priority } = facts;
  const openStepKeys = new Set(openRows.flatMap(({ row }) => row.stepKey === undefined ? [] : [row.stepKey]));
  return () => {
    if (snapshot?.retainedSteps !== undefined) return retainedPlanRequest(snapshot, browserMode, facts);
    const values = planValues(facts, valueDrafts);
    const copiedFrom = [...(values?.copiedFrom ?? []), ...copiedOmissionSources(copiedOmissions, snapshot, openStepKeys)];
    return StartPlanRequestSchema.parse({
      workflowId,
      submissions: values === null ? preview.submissions : [values.submission],
      ...(snapshot === null ? {} : { rerunSource: { runId: snapshot.source.runId, expectedVersion: snapshot.source.version,
        intent: "rerun", selectedStepKeys, copiedFrom }, ...acknowledged(acknowledgment) }),
      dryRun,
      browserMode,
      captureBrowserScreenshots,
      priority,
      ...workbookReferencesOf(spreadsheets, savedRows, referenceSelections, values === null ? preview.submissions.length : 1),
      selectedStepKeys,
      ...(customizeSteps && stepOmissions !== null && stepOmissions.length > 0 ? { stepOmissions } : {}),
    });
  };
}
