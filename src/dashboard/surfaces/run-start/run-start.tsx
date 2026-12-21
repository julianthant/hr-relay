import { Check } from "lucide-react";
import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { InputRunSurface, UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { EnqueuePolicy, IconName } from "../../../models/workflow/presentation.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { BareButton, Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState } from "../../ds/ui.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import "./launch-presentation.css";
import { rehireSessionMatches } from "./run-launch-readback.js";
import { readLaunchVerificationPlan } from "./run-launch-recovery.js";
import { useRunStartDialog, type RunStartDialogProps } from "./run-start-dialog-model.js";
import { RunStartFooter } from "./run-start-footer.js";
import { RunWorkflowPicker } from "./run-start-picker.js";
import { RunStartSections } from "./run-start-sections.js";
import type { StartStep } from "./run-steps-model.js";

export interface RunStartWorkflow {
  readonly launchModes?: WorkflowStartWire["launchModes"];
  readonly uploadRun?: UploadRunSurface;
  readonly workflowId: string;
  readonly label: string;
  readonly categoryId: string;
  readonly role: WorkflowModuleRole;
  readonly icon: IconName;
  readonly code?: string;
  readonly summary?: string;
  readonly enqueue: EnqueuePolicy;
  readonly version: number;
  readonly steps: readonly StartStep[];
  readonly rows?: NonNullable<WorkflowStartWire["rows"]>;
  readonly inputRun:
    | { readonly state: "present"; readonly surface: InputRunSurface }
    | { readonly state: "absent"; readonly reason: string };
  readonly spreadsheetIntake: boolean;
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: Readonly<{ id: string; keyFieldId: string; mode: "keys" | "all"; writableFields: readonly string[] }>;
  readonly workbookCheck?: Readonly<{ id: string; keyFieldId: string }>;
}

type DialogState = ReturnType<typeof useRunStartDialog>;
type Lifecycle = DialogState["lifecycle"];

function StageBar({ lifecycle, path }: { lifecycle: Lifecycle; path: DialogState["gates"]["gates"]["path"] }) {
  const { launchStages, currentStage, sending, checkOnly, send } = lifecycle;
  const activeIndex = launchStages.findIndex(entry => entry.label === currentStage);
  return <ol aria-label="Run configuration path" className="launch-stagebar">
    {launchStages.map((stage, index) => {
      const current = index === activeIndex;
      return <li key={stage.label} aria-current={current ? "step" : undefined}>
        <BareButton disabled={index > activeIndex || sending || checkOnly} aria-label={`${stage.number} ${stage.label}`} className={dsFocus} onClick={() => send({ type: "go-to", stage: stage.label, path })}>
          <span aria-hidden className="launch-stage-marker" data-current={current || undefined} data-completed={index < activeIndex || undefined}>
            {index < activeIndex ? <Check aria-hidden className={dsIcon.sm} /> : stage.number}
          </span>
          <span className={cn("text-body", current ? "font-medium" : "text-ui-secondary")}>{stage.label}</span>
        </BareButton>
      </li>;
    })}
  </ol>;
}

function retrySourceOf({ view, sending, send }: Lifecycle): (() => void) | null {
  return view.source.kind === "rerun" && view.source.load.state === "failed" && view.source.load.retryable && !sending ? () => send({ type: "retry-source" }) : null;
}

function dialogDescription({ isRerun, workflow }: Lifecycle, rerun: RunStartDialogProps["rerun"]): string {
  if (isRerun) return [workflow?.label, rerun?.source.label].filter(Boolean).join(" · ");
  return workflow ? workflow.label : "Choose a workflow to begin";
}

function checkStartBlockedReason({ checkOnly, recovery, commandBinding }: Lifecycle): string | undefined {
  if (!checkOnly || recovery === null) return undefined;
  const planUnavailable = "The saved Rehire plan is unavailable. Review the Queue to reconcile the original submission. Starting again is locked.";
  try {
    const plan = readLaunchVerificationPlan(window.sessionStorage, recovery.requestedBy);
    if (plan === undefined) return planUnavailable;
    if (!rehireSessionMatches(plan, commandBinding?.authority.profileTarget)) {
      return "This Rehire submission belongs to a different profile session. Check from the original session or review the Queue. Starting again is locked.";
    }
  } catch {
    return planUnavailable;
  }
}

function checkStartAction({ lifecycle, checks }: DialogState, blockedReason: string | undefined): (() => void) | null {
  const { authority, send } = lifecycle;
  if (blockedReason !== undefined || checks.readOnlyReason !== undefined || authority().state !== "ok") return null;
  return () => send({ type: "check-start", authority: authority() });
}

function UnavailableWorkflow({ reason, onClose }: { reason: string; onClose: () => void }) {
  return <><DialogBody><EmptyState title="Workflow unavailable" description={reason} /></DialogBody><DialogFooter><Button onClick={onClose}>Close</Button></DialogFooter></>;
}

function LaunchNotices({ state }: { state: DialogState }) {
  const { lifecycle, declaredLaunchModes, checks, dialogView, notice } = state;
  const { draftKept } = lifecycle;
  return <>
    {(declaredLaunchModes.state === "preview-only" || lifecycle.launchModes.state === "unverified" && !dialogView.onLastStage)
      && <div className="shrink-0 border-b border-ui-stroke px-5 py-3 text-body" role="status">
      {lifecycle.launchModes.state !== "live" && (!dialogView.onLastStage || dialogView.modeReason === undefined) && <p>{dialogView.modeReason ?? lifecycle.launchModes.reason}</p>}
      {declaredLaunchModes.state === "preview-only" && <p>{declaredLaunchModes.stopPoint}</p>}
    </div>}
    {notice !== null && <div className="shrink-0 border-b border-ui-stroke px-5 py-3"><FailureNotice {...notice} /></div>}
    {!dialogView.onLastStage && checks.readOnlyReason !== undefined && <p role="status" className="px-5 py-2 text-body">{checks.readOnlyReason}</p>}
    {notice === null && draftKept && <p role="status" className="m-0 shrink-0 border-b border-ui-stroke px-5 py-2 text-caption text-ui-muted">Draft kept. Your earlier entries are still here.</p>}
  </>;
}

export function RunStartDialog(props: RunStartDialogProps) {
  const { catalog, hidden = false, onCloseAutoFocus, rerun } = props;
  const state = useRunStartDialog(props);
  const { lifecycle, checks, fixCheck, submit, gates, dialogView } = state;
  const { isRerun, workflowId, sending, pickerQuery, setPickerQuery, pickWorkflow, drawn, closeAndReset, update, setCustomizeSteps, send, authority } = lifecycle;
  const selectedLaunch = catalog.find(entry => entry.id === workflowId)?.launch;
  const launchRefusal = selectedLaunch?.state === 'unavailable' ? selectedLaunch.reason : undefined;
  const checkBlockedReason = checkStartBlockedReason(lifecycle);
  return (
    <Dialog open={drawn} onOpenChange={closeAndReset}>
      <DialogContent
        onOpenAutoFocus={event => { if (isRerun) { event.preventDefault(); (event.currentTarget as HTMLElement).focus({ preventScroll: true }); } }}
        onCloseAutoFocus={event => { if (hidden) event.preventDefault(); else onCloseAutoFocus?.(event); }}
        size="lg"
        title={isRerun ? "Rerun" : "Start run"}
        description={dialogDescription(lifecycle, rerun)}
        className={cn("launch-design launch-dialog", isRerun && "launch-rerun")}
      >
        {!isRerun && <RunWorkflowPicker catalog={catalog} value={workflowId} locked={sending || lifecycle.checkOnly} onChange={pickWorkflow} query={pickerQuery} onQuery={setPickerQuery} />}
        {launchRefusal && !lifecycle.checkOnly ? <UnavailableWorkflow reason={launchRefusal} onClose={() => closeAndReset(false)} /> : <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <StageBar lifecycle={lifecycle} path={gates.gates.path} />
            <LaunchNotices state={state} />
            <RunStartSections
              view={dialogView}
              actions={{
                update, setCustomizeSteps, fixCheck, recheck: checks.recheck, retrySource: retrySourceOf(lifecycle),
                replay: checks.readOnlyReason === undefined && lifecycle.replayAllowed ? () => send({ type: "replay", authority: authority() }) : null,
                checkStart: checkStartAction(state, checkBlockedReason),
                checkBlockedReason,
              }}
            />
          </div>
          <RunStartFooter view={dialogView} submit={submit} />
        </>}
      </DialogContent>
    </Dialog>
  );
}
