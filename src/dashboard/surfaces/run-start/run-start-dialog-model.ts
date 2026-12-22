import type { DuoKeysPort } from "../settings/account/duo-key-change-model.js";
import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { firstRunSetup } from "./run-access-model.js";
import { useRunChecks, type RunCheckRow } from "./run-checks-model.js";
import { useKeepFocusInDialog } from "./run-dialog-focus.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { runStartDerived } from "./run-start-launch-view.js";
import { useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { pdfRunRequiresOcr } from "./run-start-pdfs.js";
import { useRunStartInputPreview } from "./run-start-request-model.js";
import { rowOpenFold, type OpenStepRow, type StepRow } from "./run-steps-model.js";

const offersOcrReadings = ({ form }: Pick<StepRow, "form">): boolean => form?.fields.some(field =>
  field.kind === "text-list" && field.format === "ocr-document-readings") === true;

type Lifecycle = ReturnType<typeof useRunStartLifecycle>;
type Checks = ReturnType<typeof useRunChecks>;
type SubmitRef = RefObject<(() => void) | null>;
type RunStartRerun = Readonly<{ source: RerunLaunchSource; inputText?: string | undefined; oneClick?: boolean | undefined }>;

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

function useOneClickStart(allowed: boolean, oneClickReady: boolean, submitRef: SubmitRef, { send, view }: Lifecycle) {
  const continuing = useRef(false);
  const waiting = view.unattended === "waiting";
  useEffect(() => {
    if (!allowed) continuing.current = false;
    if (!waiting || (allowed && !oneClickReady)) return;
    if (allowed) submitRef.current?.();
    send({ type: "attend" });
  }, [allowed, waiting, oneClickReady, send, submitRef]);
  return continuing;
}

function canOpenAccount({ currentStage, view, snapshot, workflowId }: Lifecycle, rerun: RunStartRerun | undefined) {
  if (currentStage !== "Start" || view.recovery.state !== "none" || view.activity.kind !== "idle") return false;
  if (!rerun) return view.source.kind === "start";
  return snapshot?.source.workflow === workflowId && snapshot.source.runId === rerun.source.runId
    && snapshot.source.version === rerun.source.expectedVersion;
}

function focusReview(check: string) {
  const focused = document.activeElement;
  if (focused !== document.body && !focused?.matches(".launch-dialog, .launch-dialog .ds-dialog-close")) return;
  const fix = document.querySelector<HTMLElement>(`[data-run-check-fix="${check}"]`);
  const row = document.querySelector<HTMLElement>(`[data-run-check="${check}"]`);
  (fix ?? row ?? document.querySelector<HTMLElement>(".launch-dialog"))?.focus();
}

function restoredReview(restored: RefObject<boolean>, open: boolean, { currentStage }: Lifecycle): boolean {
  if (!open || currentStage !== "Start") restored.current = false;
  return restored.current;
}

function useRunCheckNavigation(checks: Checks, props: RunStartDialogProps, lifecycle: Lifecycle) {
  const { open, hidden, settingsFix, rerun } = props;
  const { workflowId, installed, view, send } = lifecycle;
  const ready = open && !hidden && installed && checks.readOnlyReason === undefined && checks.state.state !== "checking";
  const visit = useRef<{ workflowId: string; source: RunStartRerun["source"] | undefined; check: string; returning: boolean } | null>(null);
  const restored = useRef(open && lifecycle.currentStage === "Start");
  const fixCheck = (item: RunCheckRow) => {
    if (!ready || item.fix === undefined || settingsFix === undefined) return;
    visit.current = { workflowId, source: rerun?.source, check: item.check, returning: false };
    if (view.unattended === "waiting") send({ type: "attend" });
    checks.prepareAfterFix();
    settingsFix.open(item.fix.section, item.fix.target);
  };
  useEffect(() => {
    const prior = visit.current, awaitsOperator = restoredReview(restored, open, lifecycle);
    if (!open || prior?.workflowId !== workflowId || prior?.source !== rerun?.source) visit.current = null;
    if (hidden && visit.current) visit.current.returning = true;
    if (!ready) return;
    if (visit.current !== null) {
      if (!visit.current.returning) return;
      visit.current.returning = false;
      focusReview(visit.current.check);
      return;
    }
    if (awaitsOperator || !canOpenAccount(lifecycle, rerun)) return;
    const missing = firstRunSetup(checks.state);
    if (missing !== undefined) fixCheck(missing);
  });
  const releaseReviewFocus = () => {
    if (visit.current !== null) visit.current.returning = false;
  };
  return { fixCheck, releaseReviewFocus };
}

export type RunStartDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden?: boolean;
  settingsFix?: Readonly<{ duoNotSetUp?: boolean | undefined; duoKeys?: Pick<DuoKeysPort, "read"> | undefined; open: (section: string, target?: string) => void }>;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied?: (workflowId: string, count?: number, runId?: string) => void;
  onCloseAutoFocus?: (event: Event) => void;
  rerun?: RunStartRerun | undefined;
};

function lifecycleOptionsOf({ rerun, ...props }: RunStartDialogProps) {
  return { hidden: false, onApplied: undefined, ...props, rerunSource: rerun?.source, rerunInputText: rerun?.inputText, rerunInOneClick: rerun?.oneClick ?? false };
}

function requiresOcrOf({ isRerun, customizeSteps, currentStage, rows, pdfSurface, pdfInput, selectedStepKeys }: Lifecycle, typedOcr: boolean): boolean {
  const ocrChoicePending = !isRerun && customizeSteps && currentStage === "Start" && rows.some(offersOcrReadings);
  return !typedOcr && !ocrChoicePending && pdfSurface !== undefined && pdfRunRequiresOcr(pdfSurface, pdfInput.draft, pdfInput.picks, selectedStepKeys);
}

function oneClickReadyOf({ snapshot, workflowId }: Lifecycle, checks: Checks): boolean {
  return snapshot !== null && snapshot.source.workflow === workflowId && checks.state.state !== "checking";
}

function canRefuseStart({ open, hidden }: ReturnType<typeof lifecycleOptionsOf>, explicit: RefObject<boolean>, checks: Checks, derived: ReturnType<typeof runStartDerived>): boolean {
  return open && !hidden && explicit.current && checks.readOnlyReason === undefined && derived.primaryInput.authority.state === "replaced";
}

function refusedStart(refusable: boolean, { dialogView, primaryInput }: ReturnType<typeof runStartDerived>, send: Lifecycle["send"]): (() => void) | null {
  if (!refusable) return null;
  return () => {
    const event = dialogView.primary.event({ ...primaryInput, authority: { state: "replaced" } });
    if (event.type === "start") send(event);
  };
}

export function useRunStartDialog(props: RunStartDialogProps) {
  const { rerun } = props;
  const options = lifecycleOptionsOf(props);
  const { open, hidden } = options;
  const submitRef = useRef<(() => void) | null>(null);
  const autoStart = useRef<(() => void) | null>(null);
  const lifecycle = useRunStartLifecycle(options, autoStart);
  const { isRerun, currentStage, workflow, openRowDrafts, send } = lifecycle;
  const typedOcr = openRowDrafts.some(offersOcrReadings);
  const checksStage = currentStage === "Start" || (!isRerun && currentStage === "Steps");
  const { duoNotSetUp, duoKeys } = props.settingsFix ?? {};
  const checks = useRunChecks(lifecycle.client, { workflowId: workflow?.workflowId, active: open && !hidden, duoNotSetUp, duoKeys,
    prepare: checksStage, open, requiresOcr: requiresOcrOf(lifecycle, typedOcr) });
  const { fixCheck, releaseReviewFocus } = useRunCheckNavigation(checks, props, lifecycle);
  const typedInputRef = useRef<HTMLTextAreaElement>(null);
  const preview = useRunStartInputPreview(lifecycle, rerun?.source);
  const { submissions } = preview;
  const openRows: readonly OpenStepRow[] = useMemo(() => openRowDrafts.map(({ row, form, draft }) => rowOpenFold(row, form, draft, { submissions })),
    [openRowDrafts, submissions]);
  const derived = runStartDerived({ lifecycle, checks, preview, openRows, typedOcr, typedInputRef });
  const allowed = open && !hidden && checks.eligible;
  const oneClickReady = !derived.spreadsheetsReading && oneClickReadyOf(lifecycle, checks);
  useKeepFocusInDialog(lifecycle.drawn, releaseReviewFocus);
  const continuing = useOneClickStart(allowed, oneClickReady, submitRef, lifecycle);
  const explicit = useRef(false);
  const submit = hidden || !derived.dialogView.primary.enabled ? null : () => {
    try {
      const event = derived.dialogView.primary.event(derived.primaryInput);
      if (event.type === "start") continuing.current = allowed;
      explicit.current = event.type === "start" && lifecycle.view.unattended === undefined;
      send(event);
    } catch (caught) { lifecycle.setRequestProblem(caught instanceof Error ? caught.message : String(caught)); }
  };
  submitRef.current = submit;
  const refusable = canRefuseStart(options, explicit, checks, derived);
  autoStart.current = allowed && continuing.current ? submit : refusedStart(refusable && submit !== null, derived, send);
  useEnterToSubmit(lifecycle.drawn, derived.dialogView.onLastStage, submitRef);
  return { lifecycle, checks, fixCheck, submit, ...derived };
}
