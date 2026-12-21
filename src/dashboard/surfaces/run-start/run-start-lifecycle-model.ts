import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { runStartRefusalToast, sampleRunRefusalToast } from "../../app/commands/command-result.js";
import { useRunDialogMachine } from "./run-dialog-machine.js";
import type { AuthorityCheck, RunDialogEffects } from "./run-dialog-model.js";
import { heldFingerprint, recoveryFacts, sendingExists, visibleRunDialog } from "./run-dialog-state.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchRestore from "./run-launch-draft-restore.js";
import { dismissLaunchRecovery } from "./run-launch-recovery.js";
import { checkRetainedRehire, rehireSessionMatches } from "./run-launch-readback.js";
import { useRunStartDraft, type RunStartLifecycleOptions } from "./run-start-lifecycle-draft.js";
import { workflowById } from "./run-start-model.js";
import { openRunStartDialog, retainRunStart, useOpenRefs, type OpenContext } from "./run-start-open-model.js";
import { restorePdfRun } from "./run-start-pdfs.js";
import { canReplay, retainedModeAllowed, type EffectiveMode } from "./run-start-request-model.js";

export const RERUN_INPUT_GONE = formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text;

type Draft = ReturnType<typeof useRunStartDraft>;
type Machine = ReturnType<typeof useRunDialogMachine>;
type Refs = ReturnType<typeof useOpenRefs>;
type WarningFacts = () => Readonly<{ snapshot: ReturnType<typeof lifecycleView>["snapshot"]; workflowId: string; selectedStepKeys: readonly string[] }>;

function restoreRerunSource(restored: Parameters<RunDialogEffects["restoreSource"]>[0], form: Draft, options: RunStartLifecycleOptions, refs: Refs): void {
  const sourceWorkflow = workflowById(form.workflows, restored.source.workflow);
  if (sourceWorkflow === undefined) throw new Error("RERUN_WORKFLOW_UNAVAILABLE");
  if (restored.retainedSteps === undefined && sourceWorkflow.uploadRun?.pdfInput !== undefined) {
    const pdfs = restored.sourceInput.state === "available" ? restorePdfRun(sourceWorkflow.uploadRun, restored.sourceInput.value, options.actorId) : null;
    if (pdfs === null) throw new Error(RERUN_INPUT_GONE);
    form.pdfInput.restore(pdfs);
  }
  const next = launchRestore.restoreRerunDraft(restored, sourceWorkflow, options.rerunInputText);
  refs.live.restoredFor = sourceWorkflow;
  form.setWorkflowId(sourceWorkflow.workflowId);
  form.draftRef.current = next;
  form.setDraft(next);
}
function runDialogEffects(form: Draft, options: RunStartLifecycleOptions, refs: Refs,
  facts: { warningFacts: WarningFacts; currentMode: RefObject<EffectiveMode | undefined> }): Omit<RunDialogEffects, "autoStart"> {
  const { launchService, toast, commandBindingRef } = form;
  return {
    loadSource: async source => {
      const response = await launchService.openRerun({ runId: source.runId, expectedVersion: source.expectedVersion });
      if (response.state === "refused" && response.code === "sample-run") {
        toast(sampleRunRefusalToast());
        options.onOpenChange(false);
      }
      if (response.state === "refused") throw new Error(`Rerun unavailable: ${response.code}`);
      return response.snapshot;
    },
    restoreSource: restored => restoreRerunSource(restored, form, options, refs),
    requestPlan: planRequest => launchService.preview(planRequest),
    checkWarnings: () => {
      const { snapshot, workflowId, selectedStepKeys } = facts.warningFacts();
      if (snapshot === null) return Promise.reject(new Error("RERUN_SOURCE_UNAVAILABLE"));
      return launchService.previewWarnings({ workflowId, source: { runId: snapshot.source.runId,
        expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys } });
    },
    retain: retainRunStart(form),
    submit: (command, verification) => {
      const binding = commandBindingRef.current;
      if (binding === undefined || binding.scope.readOnlyReason !== undefined) return Promise.reject(new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE"));
      const current = facts.currentMode.current;
      const effective = command.target.workflowId === form.workflowId && current !== undefined && current.planId === command.target.startPlanId ? current.modes : undefined;
      if (!retainedModeAllowed(form.workflows, command.target.workflowId, verification?.dryRun, effective)) return Promise.reject(new Error("RUN_LAUNCH_MODE_UNAVAILABLE"));
      return launchService.submit(command, binding, verification).then(outcome => {
        const latest = commandBindingRef.current;
        if (verification?.rehire !== undefined && (latest?.scope !== binding.scope || !binding.executor.isCurrentAuthority(binding.scope)
          || !rehireSessionMatches(verification, latest.authority.profileTarget))) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
        return outcome;
      });
    },
    dismissRecovery: command => dismissLaunchRecovery(window.sessionStorage, command),
    checkStart: (command, signal) => checkRetainedRehire(command, form.client, () => commandBindingRef.current, signal),
    recovered: (workflowId, { count, runId, partitionDay }) => {
      refs.live.keptPending = false;
      form.pdfInput.reset();
      form.update(() => launchDraft.freshLaunchDraft(form.workflow, commandBindingRef.current?.authority.today));
      form.setCustomizeSteps(false);
      options.onApplied?.(workflowId, count, runId, partitionDay);
    },
    feedback: outcome => commandBindingRef.current?.feedback(outcome),
    applied: (applied, count, _workerStartup, runId) => options.onApplied?.(applied, count, runId),
    closeDialog: () => options.onOpenChange(false),
    refusalToast: () => toast(runStartRefusalToast(formatErrorCatalogFailure(createErrorCatalogFailure("RUN_START_READINESS_UNAVAILABLE", {})).text)),
  };
}

type DialogView = ReturnType<typeof visibleRunDialog>;
function sourceFacts(view: DialogView) {
  const load = view.source.kind === "rerun" ? view.source.load : undefined;
  const ready = load?.state === "ready" ? load : undefined;
  return { snapshot: ready?.snapshot ?? null, sourceError: load?.state === "failed" ? load.message : null, acknowledgment: ready?.acknowledgment };
}
function lifecycleView(machine: Machine["state"], requestFingerprint: string, requestProblem: string | null) {
  const fingerprint = heldFingerprint(machine, requestFingerprint);
  const view = visibleRunDialog(machine, fingerprint);
  return {
    fingerprint, view, plan: view.shown?.plan ?? null, ...recoveryFacts(view), ...sourceFacts(view),
    busy: view.activity.kind !== "idle", error: requestProblem ?? view.problem ?? null,
    sending: sendingExists(view),
  };
}
function useDraftKeptNotice(open: boolean, refs: Refs): void {
  const { live, setDraftKept } = refs;
  useEffect(() => {
    if (!open || !live.keptPending) return;
    live.keptPending = false;
    setDraftKept(true);
    const timer = window.setTimeout(() => setDraftKept(false), 6000);
    return () => window.clearTimeout(timer);
  }, [open, live, setDraftKept]);
}
function useWorkflowSelection(form: Draft, { send, sending }: Pick<LifecycleMachine, "send" | "sending">, { setDraftKept }: Refs, catalog: RunStartLifecycleOptions["catalog"]) {
  const { workflows, update, setCurrentStage, setCustomizeSteps, setWorkflowId, pdfInput: { reset }, commandBinding, selectedWorkflowRef, lastOpenedWorkflow } = form;
  const today = commandBinding?.authority.today;
  const selectWorkflow = useCallback((next: string, preserveStage = false) => {
    reset();
    setWorkflowId(next);
    update(current => launchDraft.changeWorkflow(current, workflowById(workflows, next), today));
    if (!preserveStage) { setCurrentStage("Input"); setCustomizeSteps(false); }
  }, [workflows, update, setCurrentStage, setCustomizeSteps, setWorkflowId, reset, today]);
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
function useCloseAndReset(form: Draft, options: RunStartLifecycleOptions, send: Machine["send"], refs: Refs) {
  const { workflows, workflowId, commandBinding, draftRef } = form;
  const { onOpenChange, rerunSource } = options;
  const today = commandBinding?.authority.today;
  const { live } = refs;
  return useCallback((next: boolean) => {
    if (!next && rerunSource === undefined) {
      live.keptPending = JSON.stringify(draftRef.current) !== JSON.stringify(launchDraft.freshLaunchDraft(workflowById(workflows, workflowId), today));
    }
    if (!next) send({ type: "close" });
    onOpenChange(next);
  }, [onOpenChange, send, rerunSource, workflows, workflowId, today, draftRef, live]);
}
function useLifecycleMachine(form: Draft, options: RunStartLifecycleOptions, refs: Refs, callbacks: { submitRef: RefObject<(() => void) | null>; currentMode: RefObject<EffectiveMode | undefined> }) {
  const [requestProblem, setRequestProblem] = useState<string | null>(null);
  const { state: machine, send, cancelCheck } = useRunDialogMachine({
    open: options.open && !options.hidden,
    stage: form.currentStage,
    setStage: next => { if (!refs.live.suppressStage) form.setCurrentStage(next); },
    fingerprint: form.requestFingerprint,
    effects: { ...runDialogEffects(form, options, refs, { warningFacts: () => ({ ...form, snapshot: derived.snapshot }), currentMode: callbacks.currentMode }),
      autoStart: () => {
        callbacks.submitRef.current?.();
        send({ type: "attend" });
      } },
  });
  const derived = lifecycleView(machine, form.requestFingerprint, requestProblem);
  useEffect(() => {
    send({ type: "draft-changed" });
    setRequestProblem(null);
  }, [derived.fingerprint, send]);
  useLayoutEffect(() => { send({ type: "binding-changed" }); return cancelCheck; }, [form.commandBinding?.scope, send, cancelCheck]);
  return { ...derived, send, setRequestProblem };
}

type LifecycleMachine = ReturnType<typeof useLifecycleMachine>;
export function useRunStartLifecycle(options: RunStartLifecycleOptions, submitRef: RefObject<(() => void) | null>, currentMode: RefObject<EffectiveMode | undefined>) {
  const { open, hidden, catalog, rerunSource, rerunInOneClick } = options;
  const form = useRunStartDraft(options);
  const refs = useOpenRefs(open);
  const machine = useLifecycleMachine(form, options, refs, { submitRef, currentMode });
  const { view, send, sending, sourceError } = machine;
  const authority = (): AuthorityCheck => {
    const binding = form.commandBindingRef.current;
    return binding !== undefined && binding.scope.readOnlyReason === undefined && binding.scope.client === form.client && binding.scope.actorId === options.actorId ? { state: "ok" } : { state: "replaced" };
  };
  const { selectWorkflow, pickWorkflow } = useWorkflowSelection(form, machine, refs, catalog);
  const { live } = refs;
  live.unattended = view.unattended;
  live.sending = sending;
  live.failed = sourceError !== null;
  const drawn = open && !hidden && view.unattended === undefined && !(rerunInOneClick && refs.opened !== rerunSource);
  const openContext = useRef<OpenContext | null>(null);
  openContext.current = { form, options, send, selectWorkflow, refs };
  useEffect(() => {
    if (open && openContext.current !== null) openRunStartDialog(openContext.current);
  }, [open, form.workflows, options.panelWorkflowId, selectWorkflow, rerunSource, options.rerunInputText, rerunInOneClick, options.actorId,
    form.launchService, form.routed, form.setCustomizeSteps, form.pdfInput.reset, form.update, send, form.setPickerQuery]);
  const closeAndReset = useCloseAndReset(form, options, send, refs);
  useDraftKeptNotice(open, refs);
  return { ...form, ...machine, authority, drawn,
    replayAllowed: !machine.checkOnly && canReplay(form.workflows, machine.recovery, options.actorId) === true,
    draftKept: refs.draftKept, closeAndReset, pickWorkflow };
}
