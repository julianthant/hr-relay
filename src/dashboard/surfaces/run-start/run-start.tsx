import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Check, ListChecks } from "lucide-react";
import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import type { InputRunSurface, UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { EnqueuePolicy, IconName } from "../../../models/workflow/presentation.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { BareButton, Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState, dsFocus, dsIcon } from "../../ds/ui.js";
import { cn } from "../../lib/class-names.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import "./launch-presentation.css";
import { useRunChecks, type RunCheckRow } from "./run-checks-model.js";
import { useKeepFocusInDialog } from "./run-dialog-focus.js";
import { runDialogView, type RunDialogPrimaryInput } from "./run-dialog-view.js";
import * as launchOptions from "./run-launch-draft-options.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { RunStartFooter } from "./run-start-footer.js";
import { RERUN_INPUT_GONE, useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { pdfRunRequiresOcr } from "./run-start-pdfs.js";
import { RunWorkflowPicker } from "./run-start-picker.js";
import { runStartGates, runStartPlanRequest, useRunStartInputPreview } from "./run-start-request-model.js";
import { RunStartSections } from "./run-start-sections.js";
import { runStartSpreadsheetReadiness } from "./run-start-spreadsheets-model.js";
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

export function RunStartDialog({
  open,
  onOpenChange,
  catalog,
  panelWorkflowId,
  actorId,
  onApplied,
  onCloseAutoFocus,
  hidden = false,
  onFixCheck,
  rerunSource,
  rerunInputText,
  rerunInOneClick = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden?: boolean;
  onFixCheck?: (section: string, target?: string) => void;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied?: (workflowId: string, count?: number, runId?: string) => void;
  onOpenIntake: (workflowId: string, intakeSessionId: string) => void;
  onCloseAutoFocus?: (event: Event) => void;
  rerunSource?: RerunLaunchSource;
  rerunInputText?: string;
  rerunInOneClick?: boolean;
}) {
  const submitRef = useRef<(() => void) | null>(null);
  const { workflows, pickerQuery, setPickerQuery, client, pdfInput, launchService, isRerun, workflowId, currentStage, draft, update,
    spreadsheets, customizeSteps, setCustomizeSteps, captureBrowserScreenshots, workflow, inputRun, pdfSurface, typedDeclaration,
    declaredInput, typedValues, defaultStepKeys, steps, selectedStepKeys, savedRows, supportsDryRun, dryRunDescription, dryRun,
    launchStages, forcedByStep, handOffByStep, rows, inputDriven, openRowDrafts, setRequestProblem, authority, send,
    fingerprint, view, plan, recovery, recoveryError, readback, snapshot, sourceError, acknowledgment,
    busy, error, sending, drawn, draftKept, closeAndReset, pickWorkflow } = useRunStartLifecycle({
    open, onOpenChange, hidden, catalog, panelWorkflowId, actorId, onApplied, rerunSource, rerunInputText, rerunInOneClick,
  }, submitRef);
  const { manualRows, priority: priorityChoice, browserMode, referenceSelections, copiedOmissions } = draft;
  const { library } = spreadsheets;

  const typedOcr = openRowDrafts.some(offersOcrReadings);
  const ocrChoicePending = !isRerun && customizeSteps && currentStage === "Start" && rows.some(offersOcrReadings);
  const requiresOcr = !typedOcr && !ocrChoicePending && pdfSurface !== undefined && pdfRunRequiresOcr(pdfSurface, pdfInput.draft, pdfInput.picks, selectedStepKeys);
  const checks = useRunChecks(client, { workflowId: workflow?.workflowId, active: open && !hidden, prepare: currentStage === "Start" || (!isRerun && currentStage === "Steps"), open, requiresOcr });
  const fixedCheck = useRef<{ check: string; reread: boolean } | null>(null);
  const fixCheck = (item: RunCheckRow) => {
    if (item.fix === undefined || onFixCheck === undefined) return;
    fixedCheck.current = { check: item.check, reread: false };
    checks.prepareAfterFix();
    onFixCheck(item.fix.section, item.fix.target);
  };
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

  const typedInputRef = useRef<HTMLTextAreaElement>(null);

  const preview = useRunStartInputPreview(draft, savedRows, inputRun, typedValues, snapshot, rerunSource, pdfSurface, pdfInput);
  const openRows: readonly OpenStepRow[] = useMemo(() => openRowDrafts.map(({ row, form, draft }) =>
    rowOpenFold(row, form, draft, { submissions: preview.submissions })),
    [openRowDrafts, preview.submissions]);
  const stepOmissions = useMemo(() => stepEntries(openRows), [openRows]);

  const priority = launchOptions.effectivePriority(priorityChoice, preview.entries.length);
  const buildPlanRequest = runStartPlanRequest(draft, spreadsheets, savedRows, { workflowId, snapshot, acknowledgment,
    pdfSurface, preview, selectedStepKeys, customizeSteps, openRows, stepOmissions, dryRun, captureBrowserScreenshots, priority });
  const spreadsheetReadiness = runStartSpreadsheetReadiness(spreadsheets, referenceSelections, isRerun, snapshot);
  const { spreadsheetsError, spreadsheetsReading } = spreadsheetReadiness;
  const handOff = [...handOffByStep.keys()].map(key => rows.find(row => row.stepKey === key)?.label ?? steps.find(step => step.key === key)?.label ?? key);
  const handOffReason = draft.interruptedRerun || handOff.length === 0 ? null : `Turn off ${handOff.join(", ")} if done by hand.`;
  const { gates, blockedReason, launchFields, optionsBlockedReason, multiSubject, stepsFailure, stepsBlockedReason,
    sentOmittedSteps, planOmittedSteps, rerunInputGone, dryRunGone } = runStartGates(
    draft, spreadsheets, savedRows, spreadsheetReadiness, { workflowId, inputRun, pdfSurface, pdfInput, preview, declaredInput,
      openRows, customizeSteps, stepOmissions, handOffReason, plan, snapshot, supportsDryRun, dryRun, checks, launchStages, currentStage });

  const selectedLaunch = catalog.find(entry => entry.id === workflowId)?.launch;
  const launchRefusal = selectedLaunch?.state === 'unavailable' ? selectedLaunch.reason : undefined;

  const dialogView = runDialogView(view, gates, fingerprint, {
    input: { workflow, workflowId, inputRun, pdfSurface, pdfInput, draft, typedValues, typedInputRef, preview, busy, sending,
      recovery, spreadsheets, savedRows },
    stepsView: { snapshot, rows, selectedStepKeys, manualRows, forcedByStep, handOffByStep, openRows, multiSubject,
      inputDriven, stepsFailure, copiedOmissions },
    isRerun, workflows, steps, customizeSteps, defaultStepKeys, priority, typedOcr, browserMode, supportsDryRun,
    dryRunDescription, dryRun, launchFields, checks: checks.state, typedDeclaration, sourceError, recoveryError, readback, error,
    sentOmittedSteps, planOmittedSteps, blockedReason, stepsBlockedReason, optionsBlockedReason,
  });
  const { onLastStage, planRefusal, primary } = dialogView;
  const notice: { sentence: string; action?: { label: string; onClick: () => void; icon?: ReactNode } } | null = planRefusal !== null
    ? { sentence: planRefusal.sentence, ...(planRefusal.goesToQueue ? { action: { label: "Go to queue", icon: <ListChecks aria-hidden className={dsIcon.md} />, onClick: () => closeAndReset(false) } } : {}) }
    : rerunInputGone ? { sentence: RERUN_INPUT_GONE }
    : dryRunGone ? { sentence: "No dry run here; use Start run." }
    : spreadsheetsError ? { sentence: "Spreadsheets can't be checked.", ...(sending ? {} : { action: { label: "Retry", onClick: () => void library.adapter.refreshCatalog() } }) }
    : currentStage === "Input" && pdfSurface !== undefined && pdfInput.error !== null
    ? { sentence: pdfInput.error, ...(pdfInput.retryable && !sending ? { action: { label: "Retry", onClick: pdfInput.retry } } : {}) }
    : null;
  useKeepFocusInDialog(drawn);
  const primaryInput: RunDialogPrimaryInput = { gates, authority: authority(), planRequest: buildPlanRequest, prepare: target => launchService.prepareFinal(target) };
  const submit = !primary.enabled ? null : () => {
    try { send(primary.event(primaryInput)); }
    catch (caught) { setRequestProblem(caught instanceof Error ? caught.message : String(caught)); }
  };
  submitRef.current = submit;
  const oneClickReady = open && !hidden && view.unattended === "waiting" && snapshot !== null && snapshot.source.workflow === workflowId
    && checks.state.state !== "checking" && !spreadsheetsReading;
  useEffect(() => {
    if (!oneClickReady) return;
    submitRef.current?.();
    send({ type: "attend" });
  }, [oneClickReady, send]);
  const launchesRef = useRef(false);
  launchesRef.current = onLastStage;
  useEffect(() => {
    if (!drawn) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.repeat || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target === null || (target !== document.body && target.closest('[role="dialog"]') === null)) return;
      if (launchesRef.current && target !== document.body && !target.matches(".launch-dialog")) return;
      if (target.closest('a, button, select, input[type="radio"], input[type="checkbox"], [role="checkbox"], [role="switch"], [role="combobox"], [role="listbox"], [role="menu"], [role="option"]')) return;
      if (submitRef.current === null) return;
      event.preventDefault();
      submitRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawn]);
  return (
    <Dialog open={drawn} onOpenChange={closeAndReset}>
      <DialogContent
        onOpenAutoFocus={event => { if (isRerun) { event.preventDefault(); (event.currentTarget as HTMLElement).focus({ preventScroll: true }); } }}
        onCloseAutoFocus={event => { if (hidden) event.preventDefault(); else onCloseAutoFocus?.(event); }}
        size="lg"
        title={isRerun ? "Rerun" : "Start run"}
        description={isRerun ? [workflow?.label, rerunSource?.label].filter(Boolean).join(" · ") : workflow ? workflow.label : "Choose a workflow to begin"}
        className={cn("launch-design launch-dialog", isRerun && "launch-rerun")}
      >
          {!isRerun && <RunWorkflowPicker catalog={catalog} value={workflowId} locked={sending} onChange={pickWorkflow} query={pickerQuery} onQuery={setPickerQuery} />}

          {launchRefusal ? <><DialogBody><EmptyState title="Workflow unavailable" description={launchRefusal} /></DialogBody><DialogFooter><Button onClick={() => closeAndReset(false)}>Close</Button></DialogFooter></> : <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ol aria-label="Run configuration path" className="launch-stagebar">
              {launchStages.map((stage, index) => {
                const activeIndex = launchStages.findIndex(entry => entry.label === currentStage);
                const current = index === activeIndex;
                return <li key={stage.label} aria-current={current ? "step" : undefined}>
                  <BareButton disabled={index > activeIndex || sending} aria-label={`${stage.number} ${stage.label}`} className={dsFocus} onClick={() => send({ type: "go-to", stage: stage.label, path: gates.path })}>
                  <span aria-hidden className="launch-stage-marker" data-current={current || undefined} data-completed={index < activeIndex || undefined}>{index < activeIndex ? <Check aria-hidden className={dsIcon.sm} /> : stage.number}</span>
                  <span className={cn("text-body", current ? "font-medium" : "text-ui-secondary")}>{stage.label}</span>
                  </BareButton>
                </li>;
              })}
            </ol>
            {notice !== null && <div className="shrink-0 border-b border-ui-stroke px-5 py-3"><FailureNotice {...notice} /></div>}
            {notice === null && draftKept && <p role="status" className="m-0 shrink-0 border-b border-ui-stroke px-5 py-2 text-caption text-ui-muted">Draft kept. Your earlier entries are still here.</p>}
            <RunStartSections
              view={dialogView}
              actions={{ update, setCustomizeSteps, fixCheck, recheck: checks.recheck, retrySource: view.source.kind === "rerun" && view.source.load.state === "failed" && view.source.load.retryable && !sending ? () => send({ type: "retry-source" }) : null, replay: () => send({ type: "replay", authority: authority() }) }}
            />
          </div>

          <RunStartFooter view={dialogView} submit={submit} />
        </>}
      </DialogContent>
    </Dialog>
  );
}

export function RunStartSurfaces({
  open,
  onOpenChange,
  catalog,
  panelWorkflowId,
  actorId,
  onApplied,
  onOpenIntake,
  onCloseAutoFocus,
  hidden,
  onFixCheck,
  rerunSource,
  rerunInputText,
  rerunInOneClick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden?: boolean;
  onFixCheck?: (section: string, target?: string) => void;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied?: (workflowId: string, count?: number, runId?: string) => void;
  onOpenIntake: (workflowId: string, intakeSessionId: string) => void;
  onCloseAutoFocus?: (event: Event) => void;
  rerunSource?: RerunLaunchSource;
  rerunInputText?: string;
  rerunInOneClick?: boolean;
}) {
  return (
    <RunStartDialog
      open={open}
      onOpenChange={onOpenChange}
      catalog={catalog}
      panelWorkflowId={panelWorkflowId}
      actorId={actorId}
      onApplied={onApplied}
      onOpenIntake={onOpenIntake}
      onCloseAutoFocus={onCloseAutoFocus}
      hidden={hidden}
      onFixCheck={onFixCheck}
      rerunSource={rerunSource}
      rerunInputText={rerunInputText}
      rerunInOneClick={rerunInOneClick}
    />
  );
}
