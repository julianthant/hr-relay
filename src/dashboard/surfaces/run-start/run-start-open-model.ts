import { useRef, useState } from "react";
import type { useRunDialogMachine } from "./run-dialog-machine.js";
import type { visibleRunDialog } from "./run-dialog-state.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { defaultWorkflowId, type RunStartLifecycleOptions, type useRunStartDraft } from "./run-start-lifecycle-draft.js";
import { workflowById } from "./run-start-model.js";
import type { RunStartWorkflow } from "./run-start.js";

type Draft = ReturnType<typeof useRunStartDraft>;
type Machine = ReturnType<typeof useRunDialogMachine>;
type OpenedBy = Readonly<{ actorId: string; source: RerunLaunchSource | undefined }>;
type OpenedFor = Readonly<{ source: RerunLaunchSource; text: string | undefined; service: object }>;

function sameDefinition(left: RunStartWorkflow, right: RunStartWorkflow | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export type OpenContext = Readonly<{
  form: Draft;
  options: RunStartLifecycleOptions;
  send: Machine["send"];
  selectWorkflow: (next: string, preserveStage?: boolean) => void;
  refs: ReturnType<typeof useOpenRefs>;
}>;

function keepsOpenRerun({ form, options, refs: { live } }: OpenContext): boolean {
  const { openedFor: previous, restoredFor: restored } = live;
  const reopened = previous !== undefined && previous.source === options.rerunSource && previous.text === options.rerunInputText && previous.service === form.launchService;
  const changed = restored !== undefined && !sameDefinition(restored, workflowById(form.workflows, restored.workflowId));
  return reopened && (live.sending || !live.failed && !changed);
}

function keepsSending({ form, options: { actorId, rerunSource, rerunInputText }, refs: { live } }: OpenContext): boolean {
  if (live.sending !== true || live.openedBy?.actorId !== actorId || live.openedBy.source !== rerunSource) return false;
  if (rerunSource !== undefined) live.openedFor = { source: rerunSource, text: rerunInputText, service: form.launchService };
  return true;
}

function landOnWorkflow({ form, options, selectWorkflow, refs }: OpenContext): void {
  const { workflows, routed, selectedWorkflowRef, lastOpenedWorkflow, update, commandBindingRef } = form;
  const today = commandBindingRef.current?.authority.today;
  const fallback = defaultWorkflowId(workflows, options.panelWorkflowId);
  if (lastOpenedWorkflow.current !== (routed ? selectedWorkflowRef.current : fallback)) refs.live.keptPending = false;
  if (!routed && selectedWorkflowRef.current !== fallback) selectWorkflow(fallback, true);
  if (lastOpenedWorkflow.current !== selectedWorkflowRef.current) update(current => launchDraft.changeWorkflow(current, workflowById(workflows, selectedWorkflowRef.current), today));
  lastOpenedWorkflow.current = selectedWorkflowRef.current;
}

function resetOpenDraft({ form, options: { rerunSource }, refs }: OpenContext): void {
  const { update, setCustomizeSteps, workflows, selectedWorkflowRef, commandBindingRef } = form;
  update(current => ({ ...current, valueDrafts: {}, copiedOmissions: {}, sourceInputUnchanged: false,
    ...(rerunSource === undefined ? {} : { typed: { workflowId: "", draft: {} }, text: "" }) }));
  if (rerunSource !== undefined) {
    refs.live.keptPending = false;
    setCustomizeSteps(true);
  } else if (refs.live.fromRerun) {
    setCustomizeSteps(false);
    update(() => launchDraft.freshLaunchDraft(workflowById(workflows, selectedWorkflowRef.current), commandBindingRef.current?.authority.today));
  }
  refs.live.fromRerun = rerunSource !== undefined;
}

export function openRunStartDialog(context: OpenContext): void {
  const { form, options: { rerunSource, rerunInputText, rerunInOneClick, actorId }, send, refs: { live, setOpened } } = context;
  const previous = live.openedFor;
  if (keepsSending(context) || keepsOpenRerun(context)) return;
  form.pdfInput.reset();
  form.setPickerQuery("");
  landOnWorkflow(context);
  resetOpenDraft(context);
  live.suppressStage = rerunSource === undefined;
  try { send({ type: "open", ...(rerunSource === undefined ? {} : { rerun: rerunSource,
    unattended: rerunInOneClick && (previous?.source !== rerunSource || live.unattended === "waiting") }) }); }
  finally { live.suppressStage = false; }
  live.openedFor = rerunSource === undefined ? undefined : { source: rerunSource, text: rerunInputText, service: form.launchService };
  live.openedBy = { actorId, source: rerunSource };
  live.restoredFor = undefined;
  setOpened(rerunSource);
}

type LiveOpen = {
  openedBy?: OpenedBy | undefined;
  openedFor?: OpenedFor | undefined;
  restoredFor?: RunStartWorkflow | undefined;
  unattended?: ReturnType<typeof visibleRunDialog>["unattended"];
  suppressStage?: boolean;
  sending?: boolean;
  failed?: boolean;
  fromRerun?: boolean;
  keptPending?: boolean;
};

export function useOpenRefs(open: boolean) {
  const live = useRef<LiveOpen>({}).current;
  const [opened, setOpened] = useState<RerunLaunchSource>();
  const [draftKept, setDraftKept] = useState(false);
  const [seenOpen, setSeenOpen] = useState(open);
  if (seenOpen !== open) {
    setSeenOpen(open);
    if (!open) {
      live.openedBy = undefined;
      live.openedFor = undefined;
      setOpened(undefined);
      setDraftKept(false);
    }
  }
  return { live, opened, setOpened, draftKept, setDraftKept };
}
