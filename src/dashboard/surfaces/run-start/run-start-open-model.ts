import { useRef, useState } from "react";
import type { LaunchRecovery, useRunDialogMachine, visibleRunDialog } from "./run-dialog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { readLaunchRecovery } from "./run-launch-recovery.js";
import { defaultWorkflowId, type RunStartLifecycleOptions, type useRunStartDraft } from "./run-start-lifecycle-draft.js";
import type { RunStartWorkflow } from "./run-start.js";

type Draft = ReturnType<typeof useRunStartDraft>;
type Machine = ReturnType<typeof useRunDialogMachine>;
type OpenedFor = Readonly<{ source: RerunLaunchSource; text: string | undefined; service: object }>;

function sameDefinition(left: RunStartWorkflow, right: RunStartWorkflow | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readRecoveryState(actorId: string): LaunchRecovery {
  try {
    const retained = readLaunchRecovery(window.sessionStorage, actorId);
    return retained === null ? { state: "none" } : { state: "retained", command: retained };
  } catch { return { state: "unreadable", message: "Relay cannot send the saved start again. Check the queue first." }; }
}

export type OpenContext = Readonly<{
  form: Draft;
  options: RunStartLifecycleOptions;
  send: Machine["send"];
  selectWorkflow: (next: string, preserveStage?: boolean) => void;
  refs: ReturnType<typeof useOpenRefs>;
}>;

function keepsOpenRerun({ form, options, refs }: OpenContext): boolean {
  const previous = refs.openedFor.current, restored = refs.restoredFor.current;
  const reopened = previous !== undefined && previous.source === options.rerunSource && previous.text === options.rerunInputText && previous.service === form.launchService;
  const changed = restored !== undefined && !sameDefinition(restored, form.workflows.find(entry => entry.workflowId === restored.workflowId));
  return reopened && (refs.held.current.sending || !refs.held.current.failed && !changed);
}

function landOnWorkflow({ form, options, selectWorkflow, refs }: OpenContext): void {
  const { workflows, routed, selectedWorkflowRef, lastOpenedWorkflow, update, commandBindingRef } = form;
  const today = commandBindingRef.current?.authority.today;
  const fallback = defaultWorkflowId(workflows, options.panelWorkflowId);
  if (lastOpenedWorkflow.current !== (routed ? selectedWorkflowRef.current : fallback)) refs.keptPending.current = false;
  if (!routed && selectedWorkflowRef.current !== fallback) selectWorkflow(fallback, true);
  if (lastOpenedWorkflow.current !== selectedWorkflowRef.current) update(current => launchDraft.changeWorkflow(current, workflows.find(entry => entry.workflowId === selectedWorkflowRef.current), today));
  lastOpenedWorkflow.current = selectedWorkflowRef.current;
}

function resetOpenDraft({ form, options: { rerunSource }, refs }: OpenContext): void {
  const { update, setCustomizeSteps, workflows, selectedWorkflowRef, commandBindingRef } = form;
  update(current => ({ ...current, valueDrafts: {}, copiedOmissions: {}, sourceInputUnchanged: false,
    ...(rerunSource === undefined ? {} : { typed: { workflowId: "", draft: {} }, text: "" }) }));
  if (rerunSource !== undefined) setCustomizeSteps(true);
  else if (refs.fromRerun.current) {
    setCustomizeSteps(false);
    update(() => launchDraft.freshLaunchDraft(workflows.find(entry => entry.workflowId === selectedWorkflowRef.current), commandBindingRef.current?.authority.today));
  }
  refs.fromRerun.current = rerunSource !== undefined;
}

export function openRunStartDialog(context: OpenContext): void {
  const { form, options: { rerunSource, rerunInputText, rerunInOneClick, actorId }, send, refs } = context;
  const previous = refs.openedFor.current;
  if (keepsOpenRerun(context)) return;
  form.resetPdfs();
  form.setPickerQuery("");
  landOnWorkflow(context);
  const recovery = readRecoveryState(actorId);
  resetOpenDraft(context);
  refs.suppressStage.current = rerunSource === undefined;
  try { send({ type: "open", recovery, ...(rerunSource === undefined ? {} : { rerun: rerunSource,
    unattended: rerunInOneClick && (previous?.source !== rerunSource || refs.unattended.current === "waiting") }) }); }
  finally { refs.suppressStage.current = false; }
  refs.openedFor.current = rerunSource === undefined ? undefined : { source: rerunSource, text: rerunInputText, service: form.launchService };
  refs.restoredFor.current = undefined;
  refs.setOpened(rerunSource);
}

export function useOpenRefs(open: boolean) {
  const openedFor = useRef<OpenedFor | undefined>(undefined);
  const restoredFor = useRef<RunStartWorkflow | undefined>(undefined);
  const [opened, setOpened] = useState<RerunLaunchSource>();
  const [draftKept, setDraftKept] = useState(false);
  const [seenOpen, setSeenOpen] = useState(open);
  if (seenOpen !== open) {
    setSeenOpen(open);
    if (!open) { openedFor.current = undefined; setOpened(undefined); setDraftKept(false); }
  }
  return {
    openedFor, restoredFor, opened, setOpened, draftKept, setDraftKept,
    suppressStage: useRef(false), unattended: useRef<ReturnType<typeof visibleRunDialog>["unattended"]>(undefined), held: useRef({ sending: false, failed: false }),
    fromRerun: useRef(false), keptPending: useRef(false), workflowsRef: useRef<readonly RunStartWorkflow[]>([]),
  };
}
