import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import { useViewNavigation, useViewState } from "../../app/navigation/view-route-model.js";
import { useToasts } from "../../ds/primitives/toast-model.js";
import type { DashboardClient } from "../../client/index.js";
import { useDashboardCommandBinding, useDashboardClient } from "../../state/client-context-model.js";
import { LaunchModesSchema } from "../../../models/dashboard/bootstrap.js";
import type { TypedInputDraft, TypedInputSurface } from "../../../models/workflow/ingress.js";
import { servedLaunchWorkflows, type WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchRows from "./run-launch-draft-rows.js";
import type { LaunchDraft } from "./run-launch-draft-model.js";
import { createRunLaunchService, type RerunLaunchSource } from "./run-launch-model.js";
import { workflowById } from "./run-start-model.js";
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
  onApplied: ((workflowId: string, count?: number, runId?: string, partitionDay?: string) => void) | undefined;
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
  const onPanel = workflowById(startable, panelWorkflowId);
  const chosen = onPanel
    ?? startable.find(autoPickable)
    ?? workflowById(workflows, panelWorkflowId)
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

function typedValuesOf(typedDeclaration: TypedInputSurface | undefined, typedDraft: TypedInputDraft, steps: RunStartWorkflow["steps"], chosenKeys: readonly string[] | undefined): TypedInputDraft {
  if (typedDeclaration === undefined) return typedDraft;
  const values = { ...typedInputDefaults(typedDeclaration), ...typedDraft };
  for (const { control, key, includedByDefault } of steps) {
    if (control.state !== "selectable" || !typedDeclaration.controls.some(field => field.field === control.inputField && field.placement === "step")) continue;
    values[control.inputField] = typedControlAvailable(typedDeclaration, values, control.inputField) && (chosenKeys === undefined ? includedByDefault : chosenKeys.includes(key));
  }
  return values;
}

function defaultStepKeysOf(workflow: RunStartWorkflow | undefined, declaredInput: boolean, typedValues: TypedInputDraft): string[] {
  return workflow?.steps.filter(step => {
    const control = step.control;
    return declaredInput && control.state === "selectable" ? typedValues[control.inputField] === true : step.includedByDefault;
  }).map(step => step.key) ?? [];
}

type StepFacts = Readonly<{ draft: LaunchDraft; workflow: RunStartWorkflow | undefined; customizeSteps: boolean }>;

function useLaunchSteps({ draft, workflow, customizeSteps }: StepFacts, typedValues: TypedInputDraft, requestedStepKeys: readonly string[]) {
  const { interruptedRerun, manualRows, stepDrafts } = draft;
  const steps = workflow?.steps ?? EMPTY_STEPS;
  const stoppedByStep = useMemo(() => interruptedRerun ? new Map<string, readonly string[]>() : stoppedStepOmissions(steps, requestedStepKeys),
    [interruptedRerun, steps, requestedStepKeys]);
  const selectedStepKeys = useMemo(() => stoppedByStep.size === 0 ? requestedStepKeys : requestedStepKeys.filter(key => !stoppedByStep.has(key)),
    [requestedStepKeys, stoppedByStep]);
  const forcedByStep = useMemo(() => new Map([...forcedStepOmissions(steps, selectedStepKeys), ...stoppedByStep]), [steps, selectedStepKeys, stoppedByStep]);
  const handOffByStep = useMemo(() => handOffStepOmissions(steps, selectedStepKeys), [steps, selectedStepKeys]);
  const rows = useMemo(() => startRowsOf({ steps, rows: workflow?.rows }), [steps, workflow?.rows]);
  const inputDriven = useCallback((row: StepRow): boolean => launchRows.rowInputDriven(workflow, typedValues, row), [workflow, typedValues]);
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
  const parsed = LaunchModesSchema.safeParse(workflow?.launchModes);
  const launchModes = parsed.success ? parsed.data : { state: "unverified" as const, supportsDryRun: false, reason: "Launch support could not be verified." };
  const supportsDryRun = launchModes.supportsDryRun;
  const dryRunDescription = launchModes.state === "preview-only" ? undefined : pdfSurface?.supportsDryRun === true ? "Fill and check every step without submitting or saving." : "Fill and check every step without submitting.";
  return { inputRun, pdfSurface, typedDeclaration, declaredInput: typedDeclaration !== undefined, supportsDryRun, dryRunDescription, launchModes };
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
  const today = commandBinding?.authority.today;
  const pdfInput = usePdfRunInput(client, commandBinding);
  const service = useLaunchService(client, actorId, commandBinding);
  const { toast } = useToasts();
  const isRerun = rerunSource !== undefined;
  const [workflowId, setWorkflowId] = useViewState("launchServed", () => defaultWorkflowId(workflows, panelWorkflowId));
  const selection = useSelectedWorkflowRef(workflowId);
  const [currentStage, setCurrentStage] = useViewState("launchStage", "Input");
  const draftState = useDraftState(() => launchDraft.freshLaunchDraft(workflowById(workflows, defaultWorkflowId(workflows, panelWorkflowId)), today));
  const { draft } = draftState;
  const spreadsheets = useRunStartSpreadsheets(open, workflows, workflowId, draft);
  const workflow = spreadsheets.selectedWorkflow;
  const typedDraft = launchDraft.typedDraftOf(draft, workflowId, workflow, today);
  const [customizeSteps, setCustomizeSteps] = useViewState("launchCustomize", false);
  const customizedStepKeys = useMemo(() => [...launchDraft.selectedStepKeys(draft, workflow)], [draft, workflow]);
  const input = inputFacts(workflow, draft);
  const { typedDeclaration, declaredInput } = input;
  const chosenStepKeys = customizeSteps || isRerun ? customizedStepKeys : undefined;
  const typedValues = useMemo(() => typedValuesOf(typedDeclaration, typedDraft, draft.interruptedRerun ? EMPTY_STEPS : workflow?.steps ?? EMPTY_STEPS, chosenStepKeys),
    [typedDeclaration, typedDraft, workflow, chosenStepKeys, draft.interruptedRerun]);
  const defaultStepKeys = useMemo(() => defaultStepKeysOf(workflow, declaredInput, typedValues), [workflow, declaredInput, typedValues]);
  const base = { client, commandBinding, isRerun, workflowId, workflow, spreadsheets, customizeSteps, ...draftState, ...input };
  const launchStages = useStageReconcile(isRerun, customizeSteps, setCurrentStage);
  const form = {
    ...base, ...service, ...selection, ...useLaunchSteps(base, typedValues, chosenStepKeys ?? defaultStepKeys),
    savedRows: useRunStartWorkbookRows(base, open, actorId), dryRun: draft.dryRunRequested, captureBrowserScreenshots: true,
    workflows, routed, pickerQuery, setPickerQuery, pdfInput, toast, setWorkflowId, currentStage, setCurrentStage, setCustomizeSteps,
    typedValues, defaultStepKeys, launchStages,
  };
  return { ...form, requestFingerprint: JSON.stringify([input.launchModes, runStartRequestFingerprint(form, rerunSource)]) };
}
