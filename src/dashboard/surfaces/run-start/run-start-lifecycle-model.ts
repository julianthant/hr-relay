import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { runStartRefusalToast, sampleRunRefusalToast } from "../../app/commands/command-result.js";
import { heldFingerprint, useRunDialogMachine, visibleRunDialog, type AuthorityCheck, type RunDialogEffects } from "./run-dialog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import { readLaunchVerificationPlan, retainLaunchFinal, dismissLaunchRecovery } from "./run-launch-recovery.js";
import { useRunStartDraft, type RunStartLifecycleOptions } from "./run-start-lifecycle-draft.js";
import { openRunStartDialog, useOpenRefs, type OpenContext } from "./run-start-open-model.js";
import { restorePdfRun } from "./run-start-pdfs.js";
import type { RunStartWorkflow } from "./run-start.js";

export const RERUN_INPUT_GONE = formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text;

type Draft = ReturnType<typeof useRunStartDraft>;
type Machine = ReturnType<typeof useRunDialogMachine>;
type WarningFacts = () => Readonly<{ snapshot: ReturnType<typeof lifecycleView>["snapshot"]; workflowId: string; selectedStepKeys: readonly string[] }>;
type EffectDeps = Readonly<{
  form: Draft;
  options: RunStartLifecycleOptions;
  workflowsRef: RefObject<readonly RunStartWorkflow[]>;
  restoredFor: RefObject<RunStartWorkflow | undefined>;
  warningFacts: WarningFacts;
  attend: () => void;
}>;

function restoreRerunSource(restored: Parameters<RunDialogEffects["restoreSource"]>[0], { form, options, workflowsRef, restoredFor }: EffectDeps): void {
  const sourceWorkflow = workflowsRef.current.find(entry => entry.workflowId === restored.source.workflow);
  if (sourceWorkflow === undefined) throw new Error("RERUN_WORKFLOW_UNAVAILABLE");
  if (restored.retainedSteps === undefined && sourceWorkflow.uploadRun?.pdfInput !== undefined) {
    const pdfs = restored.sourceInput.state === "available" ? restorePdfRun(sourceWorkflow.uploadRun, restored.sourceInput.value, options.actorId) : null;
    if (pdfs === null) throw new Error(RERUN_INPUT_GONE);
    form.pdfInput.restore(pdfs);
  }
  const next = launchDraft.restoreRerunDraft(restored, sourceWorkflow, options.rerunInputText);
  restoredFor.current = sourceWorkflow;
  form.setWorkflowId(sourceWorkflow.workflowId);
  form.draftRef.current = next;
  form.setDraft(next);
}

function runDialogEffects(deps: EffectDeps): RunDialogEffects {
  const { form: { launchService, toast, commandBindingRef }, options: { onOpenChange, onApplied }, warningFacts, attend } = deps;
  return {
    loadSource: async source => {
      const response = await launchService.openRerun({ runId: source.runId, expectedVersion: source.expectedVersion });
      if (response.state === "refused" && response.code === "sample-run") {
        toast(sampleRunRefusalToast());
        onOpenChange(false);
      }
      if (response.state === "refused") throw new Error(`Rerun unavailable: ${response.code}`);
      return response.snapshot;
    },
    restoreSource: restored => restoreRerunSource(restored, deps),
    requestPlan: planRequest => launchService.preview(planRequest),
    checkWarnings: () => {
      const { snapshot, workflowId, selectedStepKeys } = warningFacts();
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
    autoStart: attend,
  };
}

type DialogView = ReturnType<typeof visibleRunDialog>;

function sourceFacts(view: DialogView) {
  const load = view.source.kind === "rerun" ? view.source.load : undefined;
  const ready = load?.state === "ready" ? load : undefined;
  return { snapshot: ready?.snapshot ?? null, sourceError: load?.state === "failed" ? load.message : null, acknowledgment: ready?.acknowledgment };
}

function recoveryFacts(view: DialogView) {
  const retained = view.recovery.state === "retained" ? view.recovery : undefined;
  return {
    recovery: retained?.command ?? null,
    recoveryError: view.recovery.state === "unreadable" ? view.recovery.message : null,
    readback: retained !== undefined && retained.answer !== undefined,
  };
}

function lifecycleView(machine: Machine["state"], requestFingerprint: string, requestProblem: string | null) {
  const fingerprint = heldFingerprint(machine, requestFingerprint);
  const view = visibleRunDialog(machine, fingerprint);
  return {
    fingerprint, view, plan: view.shown?.plan ?? null, ...recoveryFacts(view), ...sourceFacts(view),
    busy: view.activity.kind !== "idle", error: requestProblem ?? view.problem ?? null,
    sending: [view.activity, ...view.detached].some(request => request.kind === "submitting" || request.kind === "replanning"),
  };
}

function useDraftKeptNotice(open: boolean, refs: ReturnType<typeof useOpenRefs>): void {
  const { keptPending, setDraftKept } = refs;
  useEffect(() => {
    if (!open || !keptPending.current) return;
    keptPending.current = false;
    setDraftKept(true);
    const timer = window.setTimeout(() => setDraftKept(false), 6000);
    return () => window.clearTimeout(timer);
  }, [open, keptPending, setDraftKept]);
}

type SelectionInputs = Readonly<{ form: Draft; send: Machine["send"]; sending: boolean; refs: ReturnType<typeof useOpenRefs>; catalog: RunStartLifecycleOptions["catalog"] }>;

function useWorkflowSelection({ form, send, sending, refs, catalog }: SelectionInputs) {
  const { workflows, update, setCurrentStage, setCustomizeSteps, setWorkflowId, resetPdfs, commandBinding, selectedWorkflowRef, lastOpenedWorkflow } = form;
  const today = commandBinding?.authority.today;
  const selectWorkflow = useCallback((next: string, preserveStage = false) => {
    resetPdfs();
    setWorkflowId(next);
    update(current => launchDraft.changeWorkflow(current, workflows.find(entry => entry.workflowId === next), today));
    if (!preserveStage) { setCurrentStage("Input"); setCustomizeSteps(false); }
  }, [workflows, update, setCurrentStage, setCustomizeSteps, setWorkflowId, resetPdfs, today]);
  const { setDraftKept } = refs;
  const pickWorkflow = useCallback((id: string) => {
    if (selectedWorkflowRef.current === id || sending) return;
    const entry = catalog.find(flow => flow.id === id);
    if (!entry || entry.launch.state === "unavailable") return;
    selectedWorkflowRef.current = id;
    if (!entry.served) return;
    lastOpenedWorkflow.current = id;
    setDraftKept(false);
    send({ type: "pick-workflow" });
    selectWorkflow(id);
  }, [catalog, selectWorkflow, send, sending, selectedWorkflowRef, lastOpenedWorkflow, setDraftKept]);
  return { selectWorkflow, pickWorkflow };
}

function useCloseAndReset(form: Draft, options: RunStartLifecycleOptions, send: Machine["send"], refs: ReturnType<typeof useOpenRefs>) {
  const { workflows, workflowId, commandBinding, draftRef } = form;
  const { onOpenChange, rerunSource } = options;
  const today = commandBinding?.authority.today;
  const { keptPending } = refs;
  return useCallback((next: boolean) => {
    if (!next && rerunSource === undefined) {
      keptPending.current = JSON.stringify(draftRef.current) !== JSON.stringify(launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === workflowId), today));
    }
    if (!next) send({ type: "close" });
    onOpenChange(next);
  }, [onOpenChange, send, rerunSource, workflows, workflowId, today, draftRef, keptPending]);
}

function useLifecycleMachine(form: Draft, options: RunStartLifecycleOptions, refs: ReturnType<typeof useOpenRefs>, submitRef: RefObject<(() => void) | null>) {
  const [requestProblem, setRequestProblem] = useState<string | null>(null);
  refs.workflowsRef.current = form.workflows;
  const { state: machine, send } = useRunDialogMachine({
    stage: form.currentStage,
    setStage: next => { if (!refs.suppressStage.current) form.setCurrentStage(next); },
    fingerprint: form.requestFingerprint,
    effects: runDialogEffects({ form, options, workflowsRef: refs.workflowsRef, restoredFor: refs.restoredFor,
      warningFacts: () => ({ snapshot: derived.snapshot, workflowId: form.workflowId, selectedStepKeys: form.selectedStepKeys }),
      attend: () => { submitRef.current?.(); send({ type: "attend" }); } }),
  });
  const derived = lifecycleView(machine, form.requestFingerprint, requestProblem);
  useEffect(() => { send({ type: "draft-changed" }); setRequestProblem(null); }, [derived.fingerprint, send]);
  useEffect(() => { send({ type: "binding-changed" }); }, [form.commandBinding?.scope, send]);
  return { ...derived, send, setRequestProblem };
}

export function useRunStartLifecycle(options: RunStartLifecycleOptions, submitRef: RefObject<(() => void) | null>) {
  const { open, hidden, catalog, rerunSource, rerunInOneClick } = options;
  const form = useRunStartDraft(options);
  const refs = useOpenRefs(open);
  const machine = useLifecycleMachine(form, options, refs, submitRef);
  const { view, send, sending, sourceError } = machine;
  const authority = (): AuthorityCheck => {
    const binding = form.commandBindingRef.current;
    return binding !== undefined && binding.scope.client === form.client && binding.scope.actorId === options.actorId ? { state: "ok" } : { state: "replaced" };
  };
  const { selectWorkflow, pickWorkflow } = useWorkflowSelection({ form, send, sending, refs, catalog });
  refs.unattended.current = view.unattended;
  refs.held.current = { sending, failed: sourceError !== null };
  const drawn = open && !hidden && view.unattended === undefined && !(rerunInOneClick && refs.opened !== rerunSource);
  const openContext = useRef<OpenContext | null>(null);
  openContext.current = { form, options, send, selectWorkflow, refs };
  useEffect(() => {
    if (open && openContext.current !== null) openRunStartDialog(openContext.current);
  }, [open, form.workflows, options.panelWorkflowId, selectWorkflow, rerunSource, options.rerunInputText, rerunInOneClick, options.actorId,
    form.launchService, form.routed, form.setCustomizeSteps, form.resetPdfs, form.update, send, form.setPickerQuery]);
  const closeAndReset = useCloseAndReset(form, options, send, refs);
  useDraftKeptNotice(open, refs);
  return { ...form, ...machine, authority, drawn, draftKept: refs.draftKept, closeAndReset, pickWorkflow };
}
