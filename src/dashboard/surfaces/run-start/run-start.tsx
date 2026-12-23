import { useContext, useRef, type Ref } from "react";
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
import { RunAssistantContext, useRunDialogReportRef } from "./run-assistant-model.js";
import { useRunStartDialog, type RunStartDialogProps } from "./run-start-dialog-model.js";
import { RunStartFooter } from "./run-start-footer.js";
import { RunWorkflowPicker } from "./run-start-picker.js";
import { RunStartSections } from "./run-start-sections.js";
import type { StartStep } from "./run-steps-model.js";

export interface RunStartWorkflow {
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
  const { launchStages, currentStage, sending, send } = lifecycle;
  const activeIndex = launchStages.findIndex(entry => entry.label === currentStage);
  return <ol aria-label="Run configuration path" className="launch-stagebar">
    {launchStages.map((stage, index) => {
      const current = index === activeIndex;
      return <li key={stage.label} aria-current={current ? "step" : undefined}>
        <BareButton disabled={index > activeIndex || sending} aria-label={`${stage.number} ${stage.label}`} className={dsFocus} onClick={() => send({ type: "go-to", stage: stage.label, path })}>
          <span aria-hidden className="launch-stage-marker" data-current={current || undefined} data-completed={index < activeIndex || undefined}>
            {index < activeIndex ? <Check aria-hidden className={dsIcon.sm} /> : stage.number}
          </span>
          <span className={cn("text-body", current ? "font-medium" : "text-ui-secondary")}>{stage.label}</span>
        </BareButton>
      </li>;
    })}
  </ol>;
}

function StatusRow({ unanswered, draftKept }: { unanswered: boolean; draftKept: boolean }) {
  if (!unanswered && !draftKept) return null;
  return <p role="status" className="m-0 shrink-0 border-b border-ui-stroke px-5 py-2 text-caption text-ui-muted">
    {unanswered ? "Relay has not answered yet. Check the Queue before you start this again." : "Draft kept. Your earlier entries are still here."}
  </p>;
}

function retrySourceOf({ view, sending, send }: Lifecycle): (() => void) | null {
  return view.source.kind === "rerun" && view.source.load.state === "failed" && view.source.load.retryable && !sending ? () => send({ type: "retry-source" }) : null;
}

function dialogDescription({ isRerun, workflow }: Lifecycle, rerun: RunStartDialogProps["rerun"]): string {
  if (isRerun) return [workflow?.label, rerun?.source.label].filter(Boolean).join(" · ");
  return workflow ? workflow.label : "Choose a workflow to begin";
}

function UnavailableWorkflow({ reason, onClose, reportRef }: { reason: string; onClose: () => void; reportRef: Ref<HTMLDivElement> }) {
  return <><DialogBody ref={reportRef}><EmptyState title="Workflow unavailable" description={reason} /></DialogBody><DialogFooter><Button onClick={onClose}>Close</Button></DialogFooter></>;
}

function focusOpened(event: Event, isRerun: boolean, returning: boolean): void {
  const dialog = event.currentTarget;
  if (!(dialog instanceof HTMLElement)) return;
  if (!returning && !isRerun) return;
  event.preventDefault();
  dialog.focus({ preventScroll: true });
}

function handleCloseFocus(event: Event, current: { hidden: boolean; focus: (() => void) | undefined; onCloseAutoFocus: ((event: Event) => void) | undefined }): void {
  if (!current.hidden) {
    current.onCloseAutoFocus?.(event);
    return;
  }
  event.preventDefault();
  current.focus?.();
}

function unavailableReason(catalog: RunStartDialogProps["catalog"], workflowId: string): string | undefined {
  const launch = catalog.find(entry => entry.id === workflowId)?.launch;
  return launch?.state === 'unavailable' ? launch.reason : undefined;
}

export function RunStartDialog(props: RunStartDialogProps) {
  const { catalog, hidden = false, onCloseAutoFocus, rerun } = props;
  const assistant = useContext(RunAssistantContext);
  const closeState = useRef({ hidden, focus: assistant?.focus, onCloseAutoFocus });
  closeState.current = { hidden, focus: assistant?.focus, onCloseAutoFocus };
  const closeFocus = (event: Event) => handleCloseFocus(event, closeState.current);
  const { lifecycle, fixCheck, recheck, submit, gates, dialogView, notice } = useRunStartDialog(props);
  const { isRerun, workflowId, sending, pickerQuery, setPickerQuery, pickWorkflow, drawn, draftKept, closeAndReset, update, setCustomizeSteps } = lifecycle;
  const launchRefusal = unavailableReason(catalog, workflowId);
  const reportRef = useRunDialogReportRef(assistant, drawn, launchRefusal === undefined && dialogView.showChecks);
  return (
    <Dialog open={drawn} onOpenChange={closeAndReset}>
      <DialogContent
        onOpenAutoFocus={event => focusOpened(event, isRerun, assistant?.returning() === true)}
        onCloseAutoFocus={closeFocus}
        size="lg"
        title={isRerun ? "Rerun" : "Start run"}
        description={dialogDescription(lifecycle, rerun)}
        className={cn("launch-design launch-dialog", isRerun && "launch-rerun")}
      >
        {!isRerun && <RunWorkflowPicker catalog={catalog} value={workflowId} locked={sending} onChange={pickWorkflow} query={pickerQuery} onQuery={setPickerQuery} />}
        {launchRefusal ? <UnavailableWorkflow reason={launchRefusal} onClose={() => closeAndReset(false)} reportRef={reportRef} /> : <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <StageBar lifecycle={lifecycle} path={gates.gates.path} />
            {notice !== null && <div className="shrink-0 border-b border-ui-stroke px-5 py-3"><FailureNotice {...notice} /></div>}
            <StatusRow unanswered={dialogView.unanswered} draftKept={notice === null && draftKept} />
            <RunStartSections
              reportRef={reportRef}
              view={dialogView}
              actions={{
                update, setCustomizeSteps, fixCheck, recheck, retrySource: retrySourceOf(lifecycle),
              }}
            />
          </div>
          <RunStartFooter view={dialogView} submit={submit} />
        </>}
      </DialogContent>
    </Dialog>
  );
}
