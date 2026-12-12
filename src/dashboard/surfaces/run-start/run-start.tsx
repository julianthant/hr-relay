import { useEffect, useMemo, useRef, type RefObject } from "react";
import { Check } from "lucide-react";
import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { InputRunSurface, UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { EnqueuePolicy, IconName } from "../../../models/workflow/presentation.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { BareButton, Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState, dsFocus, dsIcon } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import "./launch-presentation.css";
import { useRunChecks, type RunCheckRow } from "./run-checks-model.js";
import { useKeepFocusInDialog } from "./run-dialog-focus.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { RunStartFooter } from "./run-start-footer.js";
import { useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { runStartDerived } from "./run-start-launch-view.js";
import { pdfRunRequiresOcr } from "./run-start-pdfs.js";
import { RunWorkflowPicker } from "./run-start-picker.js";
import type { runStartGates } from "./run-start-gates.js";
import { useRunStartInputPreview } from "./run-start-request-model.js";
import { RunStartSections } from "./run-start-sections.js";
import { rowOpenFold, stepEntries, type OpenStepRow, type StartStep, type StepRow } from "./run-steps-model.js";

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

const offersOcrReadings = ({ form }: Pick<StepRow, "form">): boolean => form?.fields.some(field =>
  field.kind === "text-list" && field.format === "ocr-document-readings") === true;

type Lifecycle = ReturnType<typeof useRunStartLifecycle>;
type Checks = ReturnType<typeof useRunChecks>;
type SubmitRef = RefObject<(() => void) | null>;
export type RunStartRerun = Readonly<{ source: RerunLaunchSource; inputText?: string | undefined; oneClick?: boolean | undefined }>;

const ENTER_SKIPS = 'a, button, select, input[type="radio"], input[type="checkbox"], [role="checkbox"], [role="switch"], [role="combobox"], [role="listbox"], [role="menu"], [role="option"]';

function plainEnter(event: KeyboardEvent): boolean {
  return event.key === "Enter" && !event.repeat && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.defaultPrevented && !event.isComposing;
}

function enterSubmits(event: KeyboardEvent, launches: boolean): boolean {
  if (!plainEnter(event)) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target === null || (target !== document.body && target.closest('[role="dialog"]') === null)) return false;
  if (launches && target !== document.body && !target.matches(".launch-dialog")) return false;
  return target.closest(ENTER_SKIPS) === null;
}

function useEnterToSubmit(drawn: boolean, onLastStage: boolean, submitRef: SubmitRef): void {
  const launchesRef = useRef(false);
  launchesRef.current = onLastStage;
  useEffect(() => {
    if (!drawn) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!enterSubmits(event, launchesRef.current) || submitRef.current === null) return;
      event.preventDefault();
      submitRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawn, submitRef]);
}

function useOneClickStart(oneClickReady: boolean, submitRef: SubmitRef, send: Lifecycle["send"]): void {
  useEffect(() => {
    if (!oneClickReady) return;
    submitRef.current?.();
    send({ type: "attend" });
  }, [oneClickReady, send, submitRef]);
}

function useFixedCheckFocus(checks: Checks, hidden: boolean, onFixCheck: ((section: string, target?: string) => void) | undefined) {
  const fixedCheck = useRef<{ check: string; reread: boolean } | null>(null);
  useEffect(() => {
    const fixed = fixedCheck.current;
    if (fixed === null || hidden) return;
    if (checks.state.state === "checking") { fixed.reread = true; return; }
    if (!fixed.reread) return;
    const row = document.querySelector<HTMLElement>(`[data-run-check-fix="${fixed.check}"]`) ?? document.querySelector<HTMLElement>(`[data-run-check="${fixed.check}"]`);
    if (row === null) return;
    fixedCheck.current = null;
    row.focus();
  }, [checks.state, hidden]);
  return (item: RunCheckRow) => {
    if (item.fix === undefined || onFixCheck === undefined) return;
    fixedCheck.current = { check: item.check, reread: false };
    checks.prepareAfterFix();
    onFixCheck(item.fix.section, item.fix.target);
  };
}

function StageBar({ lifecycle, path }: { lifecycle: Lifecycle; path: ReturnType<typeof runStartGates>["gates"]["path"] }) {
  const { launchStages, currentStage, sending, send } = lifecycle;
  const activeIndex = launchStages.findIndex(entry => entry.label === currentStage);
  return <ol aria-label="Run configuration path" className="launch-stagebar">
    {launchStages.map((stage, index) => {
      const current = index === activeIndex;
      return <li key={stage.label} aria-current={current ? "step" : undefined}>
        <BareButton disabled={index > activeIndex || sending} aria-label={`${stage.number} ${stage.label}`} className={dsFocus} onClick={() => send({ type: "go-to", stage: stage.label, path })}>
          <span aria-hidden className="launch-stage-marker" data-current={current || undefined} data-completed={index < activeIndex || undefined}>{index < activeIndex ? <Check aria-hidden className={dsIcon.sm} /> : stage.number}</span>
          <span className={cn("text-body", current ? "font-medium" : "text-ui-secondary")}>{stage.label}</span>
        </BareButton>
      </li>;
    })}
  </ol>;
}

function retrySourceOf({ view, sending, send }: Lifecycle): (() => void) | null {
  return view.source.kind === "rerun" && view.source.load.state === "failed" && view.source.load.retryable && !sending ? () => send({ type: "retry-source" }) : null;
}

function dialogDescription({ isRerun, workflow }: Lifecycle, rerun: RunStartRerun | undefined): string {
  if (isRerun) return [workflow?.label, rerun?.source.label].filter(Boolean).join(" · ");
  return workflow ? workflow.label : "Choose a workflow to begin";
}

type RunStartDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden?: boolean;
  onFixCheck?: (section: string, target?: string) => void;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied?: (workflowId: string, count?: number, runId?: string) => void;
  onCloseAutoFocus?: (event: Event) => void;
  rerun?: RunStartRerun | undefined;
};

function lifecycleOptionsOf({ open, onOpenChange, catalog, panelWorkflowId, actorId, onApplied, hidden = false, rerun }: RunStartDialogProps) {
  return { open, onOpenChange, hidden, catalog, panelWorkflowId, actorId, onApplied,
    rerunSource: rerun?.source, rerunInputText: rerun?.inputText, rerunInOneClick: rerun?.oneClick ?? false };
}

function requiresOcrOf({ isRerun, customizeSteps, currentStage, rows, pdfSurface, pdfInput, selectedStepKeys }: Lifecycle, typedOcr: boolean): boolean {
  const ocrChoicePending = !isRerun && customizeSteps && currentStage === "Start" && rows.some(offersOcrReadings);
  return !typedOcr && !ocrChoicePending && pdfSurface !== undefined && pdfRunRequiresOcr(pdfSurface, pdfInput.draft, pdfInput.picks, selectedStepKeys);
}

function oneClickReadyOf({ lifecycle: { view, snapshot, workflowId }, open, checks, reading }: Readonly<{ lifecycle: Lifecycle; open: boolean; checks: Checks; reading: boolean }>): boolean {
  return open && view.unattended === "waiting" && snapshot !== null && snapshot.source.workflow === workflowId && checks.state.state !== "checking" && !reading;
}

function useRunStartDialog(props: RunStartDialogProps) {
  const { onFixCheck, rerun } = props;
  const options = lifecycleOptionsOf(props);
  const { open, hidden } = options;
  const submitRef = useRef<(() => void) | null>(null);
  const lifecycle = useRunStartLifecycle(options, submitRef);
  const { client, isRerun, currentStage, draft, workflow, savedRows, openRowDrafts, inputRun, typedValues, snapshot, pdfSurface, pdfInput, send } = lifecycle;
  const typedOcr = openRowDrafts.some(offersOcrReadings);
  const checksStage = currentStage === "Start" || (!isRerun && currentStage === "Steps");
  const checks = useRunChecks(client, workflow?.workflowId, open && !hidden, checksStage, open, requiresOcrOf(lifecycle, typedOcr));
  const fixCheck = useFixedCheckFocus(checks, hidden, onFixCheck);
  const typedInputRef = useRef<HTMLTextAreaElement>(null);
  const preview = useRunStartInputPreview({ draft, savedRows, inputRun, typedValues, snapshot, rerunSource: rerun?.source, pdfSurface, pdfInput });
  const openRows: readonly OpenStepRow[] = useMemo(() => openRowDrafts.map(({ row, form, draft: rowDraft }) =>
    rowOpenFold(row, form, rowDraft, { submissions: preview.submissions })),
    [openRowDrafts, preview.submissions]);
  const stepOmissions = useMemo(() => stepEntries(openRows), [openRows]);
  const derived = runStartDerived({ lifecycle, checks, preview, openRows, stepOmissions, typedOcr, typedInputRef });
  const submit = !derived.dialogView.primary.enabled ? null : () => {
    try { send(derived.dialogView.primary.event(derived.primaryInput)); }
    catch (caught) { lifecycle.setRequestProblem(caught instanceof Error ? caught.message : String(caught)); }
  };
  submitRef.current = submit;
  const oneClickReady = oneClickReadyOf({ lifecycle, open: open && !hidden, checks, reading: derived.spreadsheetReadiness.spreadsheetsReading });
  useKeepFocusInDialog(lifecycle.drawn);
  useOneClickStart(oneClickReady, submitRef, send);
  useEnterToSubmit(lifecycle.drawn, derived.dialogView.onLastStage, submitRef);
  return { lifecycle, checks, fixCheck, submit, ...derived };
}

function UnavailableWorkflow({ reason, onClose }: { reason: string; onClose: () => void }) {
  return <><DialogBody><EmptyState title="Workflow unavailable" description={reason} /></DialogBody><DialogFooter><Button onClick={onClose}>Close</Button></DialogFooter></>;
}

export function RunStartDialog(props: RunStartDialogProps) {
  const { catalog, hidden = false, onCloseAutoFocus, rerun } = props;
  const { lifecycle, checks, fixCheck, submit, gates, dialogView, notice } = useRunStartDialog(props);
  const { isRerun, workflowId, sending, pickerQuery, setPickerQuery, pickWorkflow, drawn, draftKept, closeAndReset, update, setCustomizeSteps, send, authority } = lifecycle;
  const selectedLaunch = catalog.find(entry => entry.id === workflowId)?.launch;
  const launchRefusal = selectedLaunch?.state === 'unavailable' ? selectedLaunch.reason : undefined;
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
        {!isRerun && <RunWorkflowPicker catalog={catalog} value={workflowId} locked={sending} onChange={pickWorkflow} query={pickerQuery} onQuery={setPickerQuery} />}
        {launchRefusal ? <UnavailableWorkflow reason={launchRefusal} onClose={() => closeAndReset(false)} /> : <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <StageBar lifecycle={lifecycle} path={gates.gates.path} />
            {notice !== null && <div className="shrink-0 border-b border-ui-stroke px-5 py-3"><FailureNotice {...notice} /></div>}
            {notice === null && draftKept && <p role="status" className="m-0 shrink-0 border-b border-ui-stroke px-5 py-2 text-caption text-ui-muted">Draft kept. Your earlier entries are still here.</p>}
            <RunStartSections
              view={dialogView}
              actions={{ update, setCustomizeSteps, fixCheck, recheck: checks.recheck, retrySource: retrySourceOf(lifecycle), replay: () => send({ type: "replay", authority: authority() }) }}
            />
          </div>
          <RunStartFooter view={dialogView} submit={submit} />
        </>}
      </DialogContent>
    </Dialog>
  );
}
