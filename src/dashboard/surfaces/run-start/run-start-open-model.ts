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
type OpenedBy = Readonly<{ actorId: string | null; source: RerunLaunchSource | undefined }>;
type OpenedFor = Readonly<{ source: RerunLaunchSource; text: string | undefined; service: object }>;

function sameDefinition(left: RunStartWorkflow, right: RunStartWorkflow | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type OpenContext = Readonly<{
  form: Draft;
  options: RunStartLifecycleOptions;
  send: Machine["send"];
  source: Machine["state"]["source"];
  sending: boolean;
  unattended: ReturnType<typeof visibleRunDialog>["unattended"];
  selectWorkflow: (next: string, preserveStage?: boolean) => void;
  refs: ReturnType<typeof useOpenRefs>;
}>;

function keepsOpenRerun({ form, options, source, sending, refs: { live } }: OpenContext): boolean {
  const { openedFor: previous, restoredFor: restored } = live;
  if (!previous || previous.source !== options.rerunSource) return false;
  if (source.kind === "rerun" && source.load.state === "failed") {
    live.openedFor = { ...previous, text: options.rerunInputText, service: form.launchService };
    return true;
  }
  if (previous.text !== options.rerunInputText || previous.service !== form.launchService) return false;
  if (sending || source.kind === "start" || source.load.state === "loading") return true;
  return restored === undefined || sameDefinition(restored, workflowById(form.workflows, restored.workflowId));
}

function keepsSending({ form, options: { actorId, rerunSource, rerunInputText }, sending, refs: { live, opened } }: OpenContext): boolean {
  if (!sending || opened?.actorId !== actorId || opened.source !== rerunSource) return false;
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

function resetOpenDraft({ form, options: { rerunSource } }: OpenContext): void {
  form.update(current => ({ ...current, valueDrafts: {}, copiedOmissions: {}, sourceInputUnchanged: false,
    ...(rerunSource === undefined ? {} : { typed: { workflowId: "", draft: {} }, text: "" }) }));
}

export function openRunStartDialog(context: OpenContext): void {
  const { form, options: { rerunSource, rerunInputText, rerunInOneClick, actorId }, send, refs: { live, setOpened } } = context;
  const previous = live.openedFor;
  if (!context.options.open || context.refs.retired) {
    live.openedFor = undefined;
    live.restoredFor = undefined;
    if (context.options.open && context.refs.retired) context.options.retire?.();
    return;
  }
  if (keepsSending(context) || keepsOpenRerun(context)) return;
  form.pdfInput.reset();
  form.setPickerQuery("");
  landOnWorkflow(context);
  resetOpenDraft(context);
  live.suppressStage = rerunSource === undefined;
  try { send({ type: "open", ...(rerunSource === undefined ? {} : { rerun: rerunSource,
    unattended: rerunInOneClick && (previous?.source !== rerunSource || context.unattended === "waiting") }) }); }
  finally { live.suppressStage = false; }
  live.openedFor = rerunSource === undefined ? undefined : { source: rerunSource, text: rerunInputText, service: form.launchService };
  live.restoredFor = undefined;
  setOpened({ actorId, source: rerunSource });
}

type LiveOpen = {
  openedFor?: OpenedFor | undefined;
  restoredFor?: RunStartWorkflow | undefined;
  suppressStage?: boolean;
  keptPending?: boolean;
};

export function useOpenRefs({ open, actorId, rerunSource }: RunStartLifecycleOptions) {
  const live = useRef<LiveOpen>({}).current;
  const [opened, setOpened] = useState<OpenedBy>();
  const [draftKept, setDraftKept] = useState(false);
  const retired = opened !== undefined && rerunSource !== undefined && opened.source === rerunSource && opened.actorId !== actorId;
  if (!open && opened !== undefined) {
    setOpened(undefined);
    setDraftKept(false);
  } else if (retired && opened.actorId !== null) {
    setOpened({ actorId: null, source: rerunSource });
  }
  return { live, opened, retired, setOpened, draftKept, setDraftKept };
}
