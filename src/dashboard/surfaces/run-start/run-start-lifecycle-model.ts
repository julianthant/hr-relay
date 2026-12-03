import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { runStartRefusalToast, sampleRunRefusalToast } from "../../app/commands/command-result.js";
import { useViewNavigation, useViewState } from "../../app/navigation/view-route-model.js";
import { useToasts } from "../../ds/ui.js";
import { useDashboardCommandBinding, useDashboardClient } from "../../state/client-context.js";
import { servedLaunchWorkflows, type WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { heldFingerprint, shownRepeatWarning, useRunDialogMachine, visibleRunDialog, type AuthorityCheck, type LaunchRecovery } from "./run-dialog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { LaunchDraft } from "./run-launch-draft-model.js";
import { createRunLaunchService, type RerunLaunchSource } from "./run-launch-model.js";
import { readLaunchRecovery, readLaunchVerificationPlan, retainLaunchFinal, dismissLaunchRecovery } from "./run-launch-recovery.js";
import { forcedStepOmissions, handOffStepOmissions, initialStepOmissionDraft, stoppedStepOmissions, typedControlAvailable, typedInputDefaults } from "./run-start-model.js";
import { restorePdfRun, usePdfRunInput } from "./run-start-pdfs.js";
import { runStartRequestFingerprint } from "./run-start-request-model.js";
import { useRunStartSpreadsheets, useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import { reconcileRunStartStage, runStartStages } from "./run-start-timeline.js";
import type { RunStartWorkflow } from "./run-start.js";
import { rowFieldsOpen, startRowsOf, type StepRow } from "./run-steps-model.js";

function sameDefinition(left: RunStartWorkflow, right: RunStartWorkflow | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isStartable(workflow: RunStartWorkflow): boolean {
  return workflow.inputRun.state === "present" || workflow.uploadRun?.pdfInput !== undefined;
}

/** a stable empty step list, so "no workflow selected" is not a fresh array each render */
const EMPTY_STEPS: RunStartWorkflow["steps"] = Object.freeze([]);

/** What the dialog reads when the served catalogue holds nothing to select. */
const NO_WORKFLOW_SELECTED = Object.freeze({
  state: "absent",
  reason: "no workflow is selected",
} as const);

/** The original input cannot be sent again: a spreadsheet, worksheet, row or PDF of the source run is gone or unreadable, or its value was protected. */
export const RERUN_INPUT_GONE = formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text;

/** Never auto-pick a harness; select one only when the operator already chose its panel. */
function defaultWorkflowId(
  workflows: readonly RunStartWorkflow[],
  panelWorkflowId: string,
): string {
  const autoPickable = (workflow: RunStartWorkflow): boolean =>
    workflow.role.kind === "standalone" || workflow.role.kind === "composition";
  const startable = workflows.filter(isStartable);
  const onPanel = startable.find((workflow) => workflow.workflowId === panelWorkflowId);
  const chosen = onPanel
    ?? startable.find(autoPickable)
    ?? workflows.find((workflow) => workflow.workflowId === panelWorkflowId)
    ?? workflows.find(autoPickable);
  return chosen === undefined ? "" : chosen.workflowId;
}

type RunStartLifecycleOptions = {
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

function useRunStartDraft({ open, catalog, panelWorkflowId, actorId, rerunSource }: RunStartLifecycleOptions) {
  const workflows = useMemo(() => servedLaunchWorkflows(catalog), [catalog]);
  const navigation = useViewNavigation();
  const routed = navigation !== undefined;
  const [pickerQuery, setPickerQuery] = useState("");
  const client = useDashboardClient();
  const commandBinding = useDashboardCommandBinding();
  const pdfInput = usePdfRunInput(client, commandBinding);
  const resetPdfs = pdfInput.reset;
  const commandBindingRef = useRef(commandBinding);
  commandBindingRef.current = commandBinding;
  const launchService = useMemo(() => createRunLaunchService(client, actorId, { uuid: () => crypto.randomUUID(), now: () => {
    const binding = commandBindingRef.current;
    if (binding === undefined || binding.scope.client !== client || binding.scope.actorId !== actorId) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
    return binding.authority.now();
  } }), [client, actorId]);
  const { toast } = useToasts();
  const isRerun = rerunSource !== undefined;

  const [workflowId, setWorkflowId] = useViewState("launchServed", () => defaultWorkflowId(workflows, panelWorkflowId));
  const selectedWorkflowRef = useRef(workflowId);
  const lastOpenedWorkflow = useRef(workflowId);
  useEffect(() => { selectedWorkflowRef.current = workflowId; }, [workflowId]);
  const [currentStage, setCurrentStage] = useViewState("launchStage", "Input");
  const [draft, setDraft] = useState(() => launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === defaultWorkflowId(workflows, panelWorkflowId)), commandBinding?.authority.today));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const update = useCallback((change: (current: LaunchDraft) => LaunchDraft) => {
    const next = change(draftRef.current);
    draftRef.current = next;
    setDraft(next);
  }, []);
  const { stepDrafts, manualRows, dryRunRequested } = draft;
  const typedDraft = launchDraft.typedDraftOf(draft, workflowId, workflows.find(entry => entry.workflowId === workflowId), commandBinding?.authority.today);
  const spreadsheets = useRunStartSpreadsheets(open, workflows, workflowId, client, commandBinding, draft, update);
  const { selectedWorkflow } = spreadsheets;
  const [customizeSteps, setCustomizeSteps] = useViewState("launchCustomize", false);
  const customizedStepKeys = useMemo(() => [...launchDraft.selectedStepKeys(draft, selectedWorkflow)], [draft, selectedWorkflow]);
  const captureBrowserScreenshots = true;

  const workflow = workflows.find((entry) => entry.workflowId === workflowId);

  const inputRun = workflow?.inputRun ?? NO_WORKFLOW_SELECTED;
  const pdfSurface = draft.interruptedRerun || workflow?.uploadRun?.pdfInput === undefined ? undefined : workflow.uploadRun;
  const typedDeclaration = inputRun.state === "present" ? inputRun.surface.typedInput : undefined;
  const declaredInput = typedDeclaration !== undefined;
  const typedValues = useMemo(() => {
    if (typedDeclaration === undefined) return typedDraft;
    const values = { ...typedInputDefaults(typedDeclaration), ...typedDraft };
    if (draft.interruptedRerun) return values;
    for (const step of workflow?.steps ?? []) {
      const control = step.control;
      if (control.state === "selectable" && typedDeclaration.controls.some(field => field.field === control.inputField && field.placement === "step"))
        values[control.inputField] = typedControlAvailable(typedDeclaration, values, control.inputField) && (customizeSteps || isRerun ? customizedStepKeys.includes(step.key) : step.includedByDefault);
    }
    return values;
  }, [typedDeclaration, typedDraft, workflow, customizeSteps, isRerun, customizedStepKeys, draft.interruptedRerun]);
  const defaultStepKeys = useMemo(() => workflow?.steps.filter(step => {
    const control = step.control;
    return declaredInput && control.state === "selectable"
      ? typedValues[control.inputField] === true
      : step.includedByDefault;
  }).map(step => step.key) ?? [], [workflow, declaredInput, typedValues]);
  const steps = workflow?.steps ?? EMPTY_STEPS;
  const requestedStepKeys = customizeSteps || isRerun ? customizedStepKeys : defaultStepKeys;
  const stoppedByStep = useMemo(() => draft.interruptedRerun ? new Map<string, readonly string[]>() : stoppedStepOmissions(steps, requestedStepKeys),
    [draft.interruptedRerun, steps, requestedStepKeys]);
  const selectedStepKeys = useMemo(() => stoppedByStep.size === 0 ? requestedStepKeys : requestedStepKeys.filter(key => !stoppedByStep.has(key)),
    [requestedStepKeys, stoppedByStep]);
  const savedRows = useRunStartWorkbookRows(spreadsheets, draft, client, commandBinding, open, isRerun, actorId, workflowId, workflow, inputRun);
  const supportsDryRun = (inputRun.state === "present" && inputRun.surface.supportsDryRun === true) || workflow?.uploadRun?.supportsDryRun === true;
  const dryRunDescription = pdfSurface?.supportsDryRun === true
    ? "Fill and check every step without submitting or saving."
    : "Fill and check every step without submitting.";
  const dryRun = supportsDryRun && dryRunRequested;
  const launchStages = useMemo(() => runStartStages(isRerun, customizeSteps), [isRerun, customizeSteps]);

  useEffect(() => {
    setCurrentStage((current) => reconcileRunStartStage(launchStages, current));
  }, [launchStages, setCurrentStage]);

  /** Lock forced omissions using the descriptor cascade; the planner owns the rule. */
  const forcedByStep = useMemo(() => new Map([...forcedStepOmissions(steps, selectedStepKeys), ...stoppedByStep]), [steps, selectedStepKeys, stoppedByStep]);
  const handOffByStep = useMemo(() => handOffStepOmissions(steps, selectedStepKeys), [steps, selectedStepKeys]);
  const rows = useMemo(() => startRowsOf({ steps, rows: workflow?.rows }), [steps, workflow?.rows]);
  const inputDriven = useCallback((row: StepRow): boolean => launchDraft.rowInputDriven(workflow, typedValues, row), [workflow, typedValues]);
  const openRowDrafts = useMemo(() => customizeSteps && !draft.interruptedRerun ? rows.flatMap(row => {
    if (row.form === undefined || inputDriven(row) || !rowFieldsOpen(row, selectedStepKeys, manualRows)) return [];
    return [{ row, form: row.form, draft: stepDrafts[row.key] ?? initialStepOmissionDraft(row.form) }];
  }) : [], [customizeSteps, rows, selectedStepKeys, manualRows, stepDrafts, inputDriven, draft.interruptedRerun]);
  const requestFingerprint = runStartRequestFingerprint(draft, spreadsheets, savedRows, pdfInput, rerunSource, workflowId, typedValues,
    customizeSteps, dryRun, captureBrowserScreenshots, selectedStepKeys, openRowDrafts);

  return {
    workflows, routed, pickerQuery, setPickerQuery, client, commandBinding, pdfInput, resetPdfs, commandBindingRef, launchService,
    toast, isRerun, workflowId, setWorkflowId, selectedWorkflowRef, lastOpenedWorkflow, currentStage, setCurrentStage,
    draft, setDraft, draftRef, update, spreadsheets, customizeSteps, setCustomizeSteps, captureBrowserScreenshots, workflow,
    inputRun, pdfSurface, typedDeclaration, declaredInput, typedValues, defaultStepKeys, steps, selectedStepKeys, savedRows,
    supportsDryRun, dryRunDescription, dryRun, launchStages, forcedByStep, handOffByStep, rows, inputDriven, openRowDrafts, requestFingerprint,
  };
}

export function useRunStartLifecycle(options: RunStartLifecycleOptions, submitRef: RefObject<(() => void) | null>) {
  const { open, onOpenChange, hidden, catalog, panelWorkflowId, actorId, onApplied, rerunSource, rerunInputText, rerunInOneClick } = options;
  const { routed, resetPdfs, commandBinding, commandBindingRef, toast, setWorkflowId, selectedWorkflowRef, lastOpenedWorkflow,
    setCurrentStage, setDraft, draftRef, requestFingerprint, ...form } = useRunStartDraft(options);
  const { workflows, setPickerQuery, client, pdfInput, launchService, workflowId, currentStage, update, setCustomizeSteps, selectedStepKeys } = form;
  const [requestProblem, setRequestProblem] = useState<string | null>(null);
  const suppressStage = useRef(false);
  const workflowsRef = useRef(workflows);
  workflowsRef.current = workflows;
  const authority = (): AuthorityCheck => {
    const binding = commandBindingRef.current;
    return binding !== undefined && binding.scope.client === client && binding.scope.actorId === actorId ? { state: "ok" } : { state: "replaced" };
  };
  /** The workflow the rerun draft was restored for. */
  const restoredFor = useRef<RunStartWorkflow | undefined>(undefined);
  const { state: machine, send } = useRunDialogMachine({
    stage: currentStage,
    setStage: next => { if (!suppressStage.current) setCurrentStage(next); },
    fingerprint: requestFingerprint,
    effects: {
      loadSource: async source => {
        const response = await launchService.openRerun({ runId: source.runId, expectedVersion: source.expectedVersion });
        if (response.state === "refused" && response.code === "sample-run") {
          // A sample run never reruns: say so in a toast and close, never as the dialog's banner.
          toast(sampleRunRefusalToast());
          onOpenChange(false);
        }
        if (response.state === "refused") throw new Error(`Rerun unavailable: ${response.code}`);
        return response.snapshot;
      },
      restoreSource: restored => {
        const sourceWorkflow = workflowsRef.current.find(entry => entry.workflowId === restored.source.workflow);
        if (sourceWorkflow === undefined) throw new Error("RERUN_WORKFLOW_UNAVAILABLE");
        if (restored.retainedSteps === undefined && sourceWorkflow.uploadRun?.pdfInput !== undefined) {
          const pdfs = restored.sourceInput.state === "available" ? restorePdfRun(sourceWorkflow.uploadRun, restored.sourceInput.value, actorId) : null;
          if (pdfs === null) throw new Error(RERUN_INPUT_GONE);
          pdfInput.restore(pdfs);
        }
        const next = launchDraft.restoreRerunDraft(restored, sourceWorkflow, rerunInputText);
        restoredFor.current = sourceWorkflow;
        setWorkflowId(sourceWorkflow.workflowId);
        draftRef.current = next;
        setDraft(next);
      },
      requestPlan: planRequest => launchService.preview(planRequest),
      checkWarnings: () => {
        if (snapshot === null) return Promise.reject(new Error("RERUN_SOURCE_UNAVAILABLE"));
        return launchService.previewWarnings({ workflowId, source: { runId: snapshot.source.runId,
          expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys } });
      },
      retain: (command, planned) => {
        retainLaunchFinal(window.sessionStorage, command, planned);
        return readLaunchVerificationPlan(window.sessionStorage, command.requestedBy);
      },
      submit: (command, verification) => {
        const binding = commandBindingRef.current;
        if (binding === undefined) return Promise.reject(new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE"));
        return launchService.submit(command, binding, verification);
      },
      dismissRecovery: command => dismissLaunchRecovery(window.sessionStorage, command),
      feedback: outcome => commandBindingRef.current?.feedback(outcome),
      applied: (applied, count, _workerStartup, runId) => onApplied?.(applied, count, runId),
      closeDialog: () => onOpenChange(false),
      refusalToast: () => toast(runStartRefusalToast(formatErrorCatalogFailure(createErrorCatalogFailure("RUN_START_READINESS_UNAVAILABLE", {})).text)),
      autoStart: () => { submitRef.current?.(); send({ type: "attend" }); },
    },
  });
  const fingerprint = heldFingerprint(machine, requestFingerprint);
  const view = visibleRunDialog(machine, fingerprint);
  const plan = view.shown?.plan ?? null;
  const expiredPlan = view.shown?.expired ?? false;
  const recovery = view.recovery.state === "retained" ? view.recovery.command : null;
  const recoveryError = view.recovery.state === "unreadable" ? view.recovery.message : null;
  const readback = view.recovery.state === "retained" && view.recovery.answer !== undefined;
  const load = view.source.kind === "rerun" ? view.source.load : undefined;
  const snapshot = load?.state === "ready" ? load.snapshot : null;
  const sourceError = load?.state === "failed" ? load.message : null;
  const warning = shownRepeatWarning(view, fingerprint) ?? null;
  const acknowledgment = load?.state === "ready" ? load.acknowledgment : undefined;
  const busy = view.activity.kind !== "idle";
  const error = requestProblem ?? view.problem ?? null;
  const sending = [view.activity, ...view.detached].some(request => request.kind === "submitting" || request.kind === "replanning");
  useEffect(() => { send({ type: "draft-changed" }); setRequestProblem(null); }, [fingerprint, send]);
  useEffect(() => { send({ type: "binding-changed" }); }, [commandBinding?.scope, send]);

  /** Changing workflow clears its parser input and bound plan; another workflow cannot reuse either. */
  const selectWorkflow = useCallback((next: string, preserveStage = false) => {
    resetPdfs();
    setWorkflowId(next);
    update(current => launchDraft.changeWorkflow(current, workflows.find(entry => entry.workflowId === next), commandBinding?.authority.today));
    if (!preserveStage) { setCurrentStage("Input"); setCustomizeSteps(false); }
  }, [workflows, update, setCurrentStage, setCustomizeSteps, setWorkflowId, resetPdfs, commandBinding?.authority.today]);

  /** The rerun this dialog is open for, and whether its one click is still going. */
  const openedFor = useRef<Readonly<{ source: RerunLaunchSource; text: string | undefined; service: object }> | undefined>(undefined);
  const [opened, setOpened] = useState<RerunLaunchSource>();
  const unattended = useRef(view.unattended);
  unattended.current = view.unattended;
  const held = useRef({ sending, failed: sourceError !== null });
  held.current = { sending, failed: sourceError !== null };
  const fromRerun = useRef(false);
  const keptPending = useRef(false);
  useEffect(() => { if (!open) { openedFor.current = undefined; setOpened(undefined); } }, [open]);
  /** Nothing is drawn while a one-click rerun goes on by itself. */
  const drawn = open && !hidden && view.unattended === undefined && !(rerunInOneClick && opened !== rerunSource);

  // Opening lands on the panel you are standing in, every time — including the
  // second time, which is why this keys on `open` rather than running once.
  useEffect(() => {
    if (!open) return;
    // A refresh under a rerun already open keeps its draft and its requests. A source that failed, or whose workflow changed, is read again once no command is out.
    const previous = openedFor.current, restored = restoredFor.current;
    const reopened = previous !== undefined && previous.source === rerunSource && previous.text === rerunInputText && previous.service === launchService;
    const changed = restored !== undefined && !sameDefinition(restored, workflows.find(entry => entry.workflowId === restored.workflowId));
    if (reopened && (held.current.sending || !held.current.failed && !changed)) return;
    const binding = commandBindingRef.current;
    resetPdfs();
    setPickerQuery("");
    // Landing on another workflow clears the draft, so there is nothing kept to announce.
    if (lastOpenedWorkflow.current !== (routed ? selectedWorkflowRef.current : defaultWorkflowId(workflows, panelWorkflowId))) keptPending.current = false;
    if (!routed && selectedWorkflowRef.current !== defaultWorkflowId(workflows, panelWorkflowId)) selectWorkflow(defaultWorkflowId(workflows, panelWorkflowId), true);
    // The Start run doors name the workflow, so an open can land on another one than the last: its draft starts clean.
    if (lastOpenedWorkflow.current !== selectedWorkflowRef.current) update(current => launchDraft.changeWorkflow(current, workflows.find(entry => entry.workflowId === selectedWorkflowRef.current), binding?.authority.today));
    lastOpenedWorkflow.current = selectedWorkflowRef.current;
    update(current => ({ ...current, valueDrafts: {}, copiedOmissions: {}, sourceInputUnchanged: false,
      ...(rerunSource === undefined ? {} : { typed: { workflowId: "", draft: {} }, text: "" }) }));
    let recoveryState: LaunchRecovery;
    try {
      const retained = readLaunchRecovery(window.sessionStorage, actorId);
      recoveryState = retained === null ? { state: "none" } : { state: "retained", command: retained };
    } catch { recoveryState = { state: "unreadable", message: "Relay cannot send the saved start again. Check the queue first." }; }
    if (rerunSource !== undefined) setCustomizeSteps(true);
    else if (fromRerun.current) {
      setCustomizeSteps(false);
      update(() => launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === selectedWorkflowRef.current), binding?.authority.today));
    }
    fromRerun.current = rerunSource !== undefined;
    // A start keeps the routed stage; only a rerun opens on its own first stage.
    suppressStage.current = rerunSource === undefined;
    try { send({ type: "open", recovery: recoveryState, ...(rerunSource === undefined ? {} : { rerun: rerunSource,
      // A dialog already open for this rerun starts over by itself only while nothing was asked for.
      unattended: rerunInOneClick && (previous?.source !== rerunSource || unattended.current === "waiting") }) }); }
    finally { suppressStage.current = false; }
    openedFor.current = rerunSource === undefined ? undefined : { source: rerunSource, text: rerunInputText, service: launchService };
    restoredFor.current = undefined;
    setOpened(rerunSource);
  }, [open, workflows, panelWorkflowId, selectWorkflow, rerunSource, rerunInputText, rerunInOneClick, actorId, launchService, routed,
    setCustomizeSteps, resetPdfs, update, send, commandBindingRef, selectedWorkflowRef, lastOpenedWorkflow, setPickerQuery]);

  /** Closing without starting keeps the draft; the next open says so for a few seconds. */
  const [draftKept, setDraftKept] = useState(false);
  const closeAndReset = useCallback((next: boolean) => {
    if (!next && rerunSource === undefined) {
      keptPending.current = JSON.stringify(draftRef.current) !== JSON.stringify(launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === workflowId), commandBinding?.authority.today));
    }
    // The close event resets the routed stage, so it goes first and closing the route then drops every launch coordinate.
    if (!next) send({ type: "close" });
    onOpenChange(next);
  }, [onOpenChange, send, rerunSource, workflows, workflowId, commandBinding?.authority.today, draftRef]);
  useEffect(() => {
    if (!open) return;
    if (!keptPending.current) return;
    keptPending.current = false;
    setDraftKept(true);
    const timer = window.setTimeout(() => setDraftKept(false), 6000);
    return () => window.clearTimeout(timer);
  }, [open]);
  useEffect(() => { if (!open) setDraftKept(false); }, [open]);

  const pickWorkflow = useCallback((id: string) => {
    if (selectedWorkflowRef.current === id || sending) return;
    const entry = catalog.find(flow => flow.id === id);
    if (!entry || entry.launch.state === "unavailable") return;
    selectedWorkflowRef.current = id;
    if (entry.served) {
      // A pick starts a clean draft here, so a later reopen on it keeps what was typed and there is nothing kept to announce now.
      lastOpenedWorkflow.current = id;
      setDraftKept(false);
      send({ type: "pick-workflow" });
      selectWorkflow(id);
    }
  }, [catalog, selectWorkflow, send, sending, selectedWorkflowRef, lastOpenedWorkflow]);

  return {
    ...form, setRequestProblem, authority, send, fingerprint, view, plan, expiredPlan, recovery, recoveryError,
    readback, snapshot, sourceError, warning, acknowledgment, busy, error, sending, drawn, draftKept, closeAndReset, pickWorkflow,
  };
}
