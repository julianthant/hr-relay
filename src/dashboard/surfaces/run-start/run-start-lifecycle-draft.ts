import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { useViewNavigation, useViewState } from "../../app/navigation/view-route-model.js";
import { useToasts } from "../../ds/ui.js";
import type { DashboardClient } from "../../client/index.js";
import { useDashboardCommandBinding, useDashboardClient } from "../../state/client-context-model.js";
import type { TypedInputDraft, TypedInputSurface } from "../../../models/workflow/ingress.js";
import { servedLaunchWorkflows, type WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { LaunchDraft } from "./run-launch-draft-model.js";
import { createRunLaunchService, type RerunLaunchSource } from "./run-launch-model.js";
import { forcedStepOmissions, handOffStepOmissions, initialStepOmissionDraft, stoppedStepOmissions } from "./run-start-omission-model.js";
import { typedControlAvailable, typedInputDefaults } from "./run-start-typed-draft.js";
import { usePdfRunInput } from "./run-start-pdfs.js";
import { runStartRequestFingerprint } from "./run-start-request-model.js";
import { useRunStartSpreadsheets, useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import { reconcileRunStartStage, runStartStages, type RunStartStage } from "./run-start-timeline.js";
import type { RunStartWorkflow } from "./run-start.js";
import { rowFieldsOpen, startRowsOf, type StepRow } from "./run-steps-model.js";

export type RunStartLifecycleOptions = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden: boolean;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied: ((workflowId: string, count?: number, runId?: string) => void) | undefined;
  rerunSource: RerunLaunchSource | undefined;
  rerunInputText: string | undefined;
  rerunInOneClick: boolean;
};

const EMPTY_STEPS: RunStartWorkflow["steps"] = Object.freeze([]);
const NO_WORKFLOW_SELECTED = Object.freeze({ state: "absent", reason: "no workflow is selected" } as const);

function isStartable(workflow: RunStartWorkflow): boolean {
  return workflow.inputRun.state === "present" || workflow.uploadRun?.pdfInput !== undefined;
}

function autoPickable(workflow: RunStartWorkflow): boolean {
  return workflow.role.kind === "standalone" || workflow.role.kind === "composition";
}

export function defaultWorkflowId(workflows: readonly RunStartWorkflow[], panelWorkflowId: string): string {
  const startable = workflows.filter(isStartable);
  const onPanel = startable.find((workflow) => workflow.workflowId === panelWorkflowId);
  const chosen = onPanel
    ?? startable.find(autoPickable)
    ?? workflows.find((workflow) => workflow.workflowId === panelWorkflowId)
    ?? workflows.find(autoPickable);
  return chosen === undefined ? "" : chosen.workflowId;
}

function boundNow(bindingRef: RefObject<DashboardCommandBinding | undefined>, client: DashboardClient, actorId: string): string {
  const binding = bindingRef.current;
  if (binding === undefined || binding.scope.client !== client || binding.scope.actorId !== actorId) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
  return binding.authority.now();
}

function useLaunchService(client: DashboardClient, actorId: string, commandBinding: DashboardCommandBinding | undefined) {
  const commandBindingRef = useRef(commandBinding);
  commandBindingRef.current = commandBinding;
  const launchService = useMemo(() => createRunLaunchService(client, actorId, { uuid: () => crypto.randomUUID(), now: () => boundNow(commandBindingRef, client, actorId) }), [client, actorId]);
  return { commandBindingRef, launchService };
}

function useSelectedWorkflowRef(workflowId: string) {
  const selectedWorkflowRef = useRef(workflowId);
  const lastOpenedWorkflow = useRef(workflowId);
  const synced = useRef(workflowId);
  if (synced.current !== workflowId) {
    synced.current = workflowId;
    selectedWorkflowRef.current = workflowId;
  }
  return { selectedWorkflowRef, lastOpenedWorkflow };
}

function useDraftState(initial: () => LaunchDraft) {
  const [draft, setDraft] = useState(initial);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const update = useCallback((change: (current: LaunchDraft) => LaunchDraft) => {
    const next = change(draftRef.current);
    draftRef.current = next;
    setDraft(next);
  }, []);
  return { draft, setDraft, draftRef, update };
}

type TypedValueFacts = Readonly<{
  typedDeclaration: TypedInputSurface | undefined;
  typedDraft: TypedInputDraft;
  workflow: RunStartWorkflow | undefined;
  stepsChosen: boolean;
  customizedStepKeys: readonly string[];
  interruptedRerun: LaunchDraft["interruptedRerun"];
}>;

function typedValuesOf({ typedDeclaration, typedDraft, workflow, stepsChosen, customizedStepKeys, interruptedRerun }: TypedValueFacts): TypedInputDraft {
  if (typedDeclaration === undefined) return typedDraft;
  const values = { ...typedInputDefaults(typedDeclaration), ...typedDraft };
  if (interruptedRerun) return values;
  for (const step of workflow?.steps ?? []) {
    const control = step.control;
    if (control.state !== "selectable" || !typedDeclaration.controls.some(field => field.field === control.inputField && field.placement === "step")) continue;
    values[control.inputField] = typedControlAvailable(typedDeclaration, values, control.inputField) && (stepsChosen ? customizedStepKeys.includes(step.key) : step.includedByDefault);
  }
  return values;
}

function defaultStepKeysOf(workflow: RunStartWorkflow | undefined, declaredInput: boolean, typedValues: TypedInputDraft): string[] {
  return workflow?.steps.filter(step => {
    const control = step.control;
    return declaredInput && control.state === "selectable" ? typedValues[control.inputField] === true : step.includedByDefault;
  }).map(step => step.key) ?? [];
}

type StepFacts = Readonly<{
  draft: LaunchDraft;
  workflow: RunStartWorkflow | undefined;
  typedValues: TypedInputDraft;
  customizeSteps: boolean;
  requestedStepKeys: readonly string[];
}>;

function useLaunchSteps({ draft, workflow, typedValues, customizeSteps, requestedStepKeys }: StepFacts) {
  const { interruptedRerun, manualRows, stepDrafts } = draft;
  const steps = workflow?.steps ?? EMPTY_STEPS;
  const stoppedByStep = useMemo(() => interruptedRerun ? new Map<string, readonly string[]>() : stoppedStepOmissions(steps, requestedStepKeys),
    [interruptedRerun, steps, requestedStepKeys]);
  const selectedStepKeys = useMemo(() => stoppedByStep.size === 0 ? requestedStepKeys : requestedStepKeys.filter(key => !stoppedByStep.has(key)),
    [requestedStepKeys, stoppedByStep]);
  const forcedByStep = useMemo(() => new Map([...forcedStepOmissions(steps, selectedStepKeys), ...stoppedByStep]), [steps, selectedStepKeys, stoppedByStep]);
  const handOffByStep = useMemo(() => handOffStepOmissions(steps, selectedStepKeys), [steps, selectedStepKeys]);
  const rows = useMemo(() => startRowsOf({ steps, rows: workflow?.rows }), [steps, workflow?.rows]);
  const inputDriven = useCallback((row: StepRow): boolean => launchDraft.rowInputDriven(workflow, typedValues, row), [workflow, typedValues]);
  const openRowDrafts = useMemo(() => customizeSteps && !interruptedRerun ? rows.flatMap(row => {
    if (row.form === undefined || inputDriven(row) || !rowFieldsOpen(row, selectedStepKeys, manualRows)) return [];
    return [{ row, form: row.form, draft: stepDrafts[row.key] ?? initialStepOmissionDraft(row.form) }];
  }) : [], [customizeSteps, rows, selectedStepKeys, manualRows, stepDrafts, inputDriven, interruptedRerun]);
  return { steps, selectedStepKeys, forcedByStep, handOffByStep, rows, inputDriven, openRowDrafts };
}

function inputFacts(workflow: RunStartWorkflow | undefined, draft: LaunchDraft) {
  const inputRun = workflow?.inputRun ?? NO_WORKFLOW_SELECTED;
  const pdfSurface = draft.interruptedRerun || workflow?.uploadRun?.pdfInput === undefined ? undefined : workflow.uploadRun;
  const typedDeclaration = inputRun.state === "present" ? inputRun.surface.typedInput : undefined;
  const supportsDryRun = (inputRun.state === "present" && inputRun.surface.supportsDryRun === true) || workflow?.uploadRun?.supportsDryRun === true;
  const dryRunDescription = pdfSurface?.supportsDryRun === true ? "Fill and check every step without submitting or saving." : "Fill and check every step without submitting.";
  return { inputRun, pdfSurface, typedDeclaration, declaredInput: typedDeclaration !== undefined, supportsDryRun, dryRunDescription };
}

function useStageReconcile(isRerun: boolean, customizeSteps: boolean, setCurrentStage: Dispatch<SetStateAction<RunStartStage>>) {
  const launchStages = useMemo(() => runStartStages(isRerun, customizeSteps), [isRerun, customizeSteps]);
  useEffect(() => {
    setCurrentStage((current) => reconcileRunStartStage(launchStages, current));
  }, [launchStages, setCurrentStage]);
  return launchStages;
}

export function useRunStartDraft({ open, catalog, panelWorkflowId, actorId, rerunSource }: RunStartLifecycleOptions) {
  const workflows = useMemo(() => servedLaunchWorkflows(catalog), [catalog]);
  const routed = useViewNavigation() !== undefined;
  const [pickerQuery, setPickerQuery] = useState("");
  const client = useDashboardClient();
  const commandBinding = useDashboardCommandBinding();
  const pdfInput = usePdfRunInput(client, commandBinding);
  const { commandBindingRef, launchService } = useLaunchService(client, actorId, commandBinding);
  const { toast } = useToasts();
  const isRerun = rerunSource !== undefined;
  const [workflowId, setWorkflowId] = useViewState("launchServed", () => defaultWorkflowId(workflows, panelWorkflowId));
  const { selectedWorkflowRef, lastOpenedWorkflow } = useSelectedWorkflowRef(workflowId);
  const [currentStage, setCurrentStage] = useViewState("launchStage", "Input");
  const { draft, setDraft, draftRef, update } = useDraftState(() => launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === defaultWorkflowId(workflows, panelWorkflowId)), commandBinding?.authority.today));
  const workflow = workflows.find((entry) => entry.workflowId === workflowId);
  const typedDraft = launchDraft.typedDraftOf(draft, workflowId, workflow, commandBinding?.authority.today);
  const spreadsheets = useRunStartSpreadsheets(open, workflows, workflowId, draft);
  const [customizeSteps, setCustomizeSteps] = useViewState("launchCustomize", false);
  const customizedStepKeys = useMemo(() => [...launchDraft.selectedStepKeys(draft, spreadsheets.selectedWorkflow)], [draft, spreadsheets.selectedWorkflow]);
  const captureBrowserScreenshots = true;
  const { inputRun, pdfSurface, typedDeclaration, declaredInput, supportsDryRun, dryRunDescription } = inputFacts(workflow, draft);
  const stepsChosen = customizeSteps || isRerun;
  const typedValues = useMemo(() => typedValuesOf({ typedDeclaration, typedDraft, workflow, stepsChosen, customizedStepKeys, interruptedRerun: draft.interruptedRerun }),
    [typedDeclaration, typedDraft, workflow, stepsChosen, customizedStepKeys, draft.interruptedRerun]);
  const defaultStepKeys = useMemo(() => defaultStepKeysOf(workflow, declaredInput, typedValues), [workflow, declaredInput, typedValues]);
  const savedRows = useRunStartWorkbookRows({ spreadsheets, draft, client, commandBinding, open, isRerun, actorId, workflowId, workflow, inputRun });
  const dryRun = supportsDryRun && draft.dryRunRequested;
  const launchStages = useStageReconcile(isRerun, customizeSteps, setCurrentStage);
  const stepView = useLaunchSteps({ draft, workflow, typedValues, customizeSteps, requestedStepKeys: stepsChosen ? customizedStepKeys : defaultStepKeys });
  const requestFingerprint = runStartRequestFingerprint({ draft, spreadsheets, savedRows, pdfInput, rerunSource, workflowId, typedValues,
    customizeSteps, dryRun, captureBrowserScreenshots, selectedStepKeys: stepView.selectedStepKeys, openRows: stepView.openRowDrafts });
  return {
    workflows, routed, pickerQuery, setPickerQuery, client, commandBinding, pdfInput, resetPdfs: pdfInput.reset, commandBindingRef, launchService,
    toast, isRerun, workflowId, setWorkflowId, selectedWorkflowRef, lastOpenedWorkflow, currentStage, setCurrentStage,
    draft, setDraft, draftRef, update, spreadsheets, customizeSteps, setCustomizeSteps, captureBrowserScreenshots, workflow,
    inputRun, pdfSurface, typedDeclaration, declaredInput, typedValues, defaultStepKeys, savedRows,
    supportsDryRun, dryRunDescription, dryRun, launchStages, ...stepView, requestFingerprint,
  };
}
