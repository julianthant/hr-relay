import { useContext, useId, useRef, type Ref } from "react";
import { Check, TriangleAlert } from "lucide-react";
import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { InputRunSurface, UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { EnqueuePolicy, IconName } from "../../../models/workflow/presentation.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { BareButton, Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState } from "../../ds/ui.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import "./launch-presentation.css";
import { RunAssistantContext, useRunDialogReportRef } from "./run-assistant-model.js";
import { useRunStartDialog, type RunStartDialogProps } from "./run-start-dialog-model.js";
import { RunStartFooter } from "./run-start-footer.js";
import { RunWorkflowPicker } from "./run-start-picker.js";
import { initialWorksheetDraft } from "./run-start-spreadsheets-model.js";
import { RunStartSections } from "./run-start-sections.js";
import type { StartStep } from "./run-steps-model.js";

export interface RunStartWorkflow {
  readonly liveHold?: string;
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

function retrySourceOf({ view: { source }, sending, send, authority }: Lifecycle): (() => void) | null {
  if (sending || source.kind !== "rerun" || source.load.state !== "failed" || !source.load.retryable) return null;
  if (source.load.expired && authority().state !== "ok") return null;
  return () => send({ type: "retry-source" });
}

function dialogDescription({ isRerun, workflow }: Lifecycle, rerun: RunStartDialogProps["rerun"]): string {
  if (isRerun) return [workflow?.label, rerun?.source.label].filter(Boolean).join(" · ");
  return workflow ? workflow.label : "Choose a workflow to begin";
}

function UnavailableWorkflow({ reason, onClose, reportRef }: { reason: string; onClose: () => void; reportRef: Ref<HTMLDivElement> }) {
  return <>
    <DialogBody ref={reportRef}><EmptyState icon={<TriangleAlert aria-hidden />} title="Workflow unavailable" description={reason} /></DialogBody>
    <DialogFooter><Button onClick={onClose}>Close</Button></DialogFooter>
  </>;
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

function typedNotice({ currentStage, unanswered, error, planRefusal, input }: DialogState["dialogView"], notice: DialogState["notice"]) {
  const { preview, savedRows, pdfSurface, inputRun, spreadsheets } = input;
  return currentStage === "Input" && !unanswered && error === null && planRefusal === null && notice === null
    && preview.problem !== null && preview.dateProblems === undefined && savedRows.rowCapability === undefined
    && pdfSurface === undefined && inputRun.state === "present" && !spreadsheets.compatibilityMissing;
}

export function RunStartDialog(props: RunStartDialogProps) {
  const { catalog, hidden = false, onCloseAutoFocus, rerun } = props;
  const assistant = useContext(RunAssistantContext);
  const closeState = useRef({ hidden, focus: assistant?.focus, onCloseAutoFocus });
  closeState.current = { hidden, focus: assistant?.focus, onCloseAutoFocus };
  const closeFocus = (event: Event) => handleCloseFocus(event, closeState.current);
  const { lifecycle, fixCheck, recheck, submit, gates, dialogView, notice } = useRunStartDialog(props);
  const { isRerun, workflowId, sending, pickerQuery, setPickerQuery, pickWorkflow, drawn, closeAndReset, update, setCustomizeSteps } = lifecycle;
  const errorId = useId();
  const typedError = typedNotice(dialogView, notice) ? errorId : undefined;
  const view = { ...dialogView, input: { ...dialogView.input, errorId: typedError } };
  const launchRefusal = unavailableReason(catalog, workflowId);
  const reportRef = useRunDialogReportRef(assistant, drawn, launchRefusal === undefined && dialogView.showChecks);
  if (drawn && !isRerun && view.showInput && launchRefusal === undefined) {
    const draft = initialWorksheetDraft(lifecycle.draft, lifecycle.spreadsheets);
    if (draft !== lifecycle.draft) lifecycle.setDraft(draft);
  }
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
            <RunStartSections
              reportRef={reportRef}
              view={view}
              actions={{
                update, setCustomizeSteps, fixCheck, recheck, retrySource: retrySourceOf(lifecycle),
              }}
            />
          </div>
          <RunStartFooter view={view} submit={submit} draftKept={lifecycle.draftKept} notice={notice} onGoToQueue={() => closeAndReset(false)} />
        </>}
      </DialogContent>
    </Dialog>
  );
}
