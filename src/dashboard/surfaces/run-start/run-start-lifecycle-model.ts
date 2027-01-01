import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import { sampleRunRefusalToast } from "../../app/commands/command-result.js";
import { useRunDialogMachine } from "./run-dialog-machine.js";
import type { AuthorityCheck, RunDialogEffects } from "./run-dialog-model.js";
import { heldFingerprint, visibleRunDialog } from "./run-dialog-state.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchRestore from "./run-launch-draft-restore.js";
import { lookUpStart, startedEarlier, type StartLookup } from "./run-launch-lookup.js";
import { useRunStartDraft, type RunStartLifecycleOptions } from "./run-start-lifecycle-draft.js";
import { refuseHeldLaunch, workflowById } from "./run-start-model.js";
import { openRunStartDialog, useOpenRefs, type OpenContext } from "./run-start-open-model.js";
import { restorePdfRun } from "./run-start-pdfs.js";

export const RERUN_INPUT_GONE = formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text;

type Draft = ReturnType<typeof useRunStartDraft>;
type Machine = ReturnType<typeof useRunDialogMachine>;
type Refs = ReturnType<typeof useOpenRefs>;
type LaunchFacts = () => Readonly<{ snapshot: ReturnType<typeof lifecycleView>["snapshot"]; submissions: readonly unknown[]; workflowId: string; selectedStepKeys: readonly string[] }>;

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

function runDialogEffects(form: Draft, options: RunStartLifecycleOptions, refs: Refs, launchFacts: LaunchFacts): Omit<RunDialogEffects, "autoStart"> {
  const { launchService, toast, commandBindingRef, workflowsRef } = form;
  const { onOpenChange } = options;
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
    restoreSource: restored => restoreRerunSource(restored, form, options, refs),
    requestPlan: async planRequest => {
      refuseHeldLaunch(workflowsRef.current, planRequest, planRequest.submissions, launchFacts().snapshot);
      return launchService.preview(planRequest);
    },
    checkWarnings: () => {
      const { snapshot, workflowId, selectedStepKeys } = launchFacts();
      if (snapshot === null) return Promise.reject(new Error("RERUN_SOURCE_UNAVAILABLE"));
      return launchService.previewWarnings({ workflowId, source: { runId: snapshot.source.runId,
        expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys } });
    },
    submit: async ({ command, plan, earlier }, wanted, unanswered) => {
      const lookup: StartLookup = { binding: () => commandBindingRef.current, wanted, unanswered };
      const started = earlier === undefined ? undefined : await startedEarlier(earlier, lookup);
      if (started !== undefined) return started;
      const { submissions, snapshot } = launchFacts();
      refuseHeldLaunch(workflowsRef.current, plan, submissions, snapshot);
      const binding = commandBindingRef.current;
      if (!wanted() || binding === undefined || binding.scope.readOnlyReason !== undefined) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
      const sent = await launchService.submit(command, binding, plan);
      return commandAttemptView(sent).view === "unknown" ? await lookUpStart(command, lookup) ?? sent : sent;
    },
    feedback: outcome => commandBindingRef.current?.feedback(outcome),
    applied: (workflowId, count, runId, receipt) => options.onApplied?.(workflowId, count, runId, receipt),
    closeDialog: () => onOpenChange(false),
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
    fingerprint, view, plan: view.shown?.plan ?? null, ...sourceFacts(view),
    busy: view.activity.kind !== "idle", error: requestProblem ?? (typeof view.problem === "string" ? view.problem : null),
    sending: [view.activity, ...view.detached].some(request => request.kind === "submitting" || request.kind === "replanning"),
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

function useLifecycleMachine(form: Draft, options: RunStartLifecycleOptions, refs: Refs, submitRef: RefObject<(() => void) | null>) {
  const [requestProblem, setRequestProblem] = useState<string | null>(null);
  const { state: machine, send } = useRunDialogMachine({
    stage: form.currentStage,
    setStage: next => { if (!refs.live.suppressStage) form.setCurrentStage(next); },
    fingerprint: form.requestFingerprint,
    effects: { ...runDialogEffects(form, options, refs, () => ({ ...form, snapshot: derived.snapshot, submissions: derived.view.shown?.request.submissions ?? [] })),
      autoStart: () => {
        submitRef.current?.();
        send({ type: "attend" });
      } },
  });
  const derived = lifecycleView(machine, form.requestFingerprint, requestProblem);
  useEffect(() => {
    send({ type: "draft-changed" });
    setRequestProblem(null);
  }, [derived.fingerprint, send]);
  const scope = form.commandBinding?.scope;
  const operator = useRef(options.actorId);
  useEffect(() => {
    const sameOperator = operator.current === options.actorId && (scope === undefined || scope.actorId === options.actorId);
    operator.current = options.actorId;
    send({ type: "binding-changed", sameOperator });
  }, [scope, options.actorId, send]);
  return { ...derived, send, setRequestProblem };
}

type LifecycleMachine = ReturnType<typeof useLifecycleMachine>;

export function useRunStartLifecycle(options: RunStartLifecycleOptions, submitRef: RefObject<(() => void) | null>) {
  const { open, hidden, catalog, rerunSource, rerunInOneClick } = options;
  const form = useRunStartDraft(options);
  const refs = useOpenRefs(open);
  const machine = useLifecycleMachine(form, options, refs, submitRef);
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
  return { ...form, ...machine, authority, drawn, draftKept: refs.draftKept, closeAndReset, pickWorkflow };
}
