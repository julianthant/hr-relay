import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { useRunChecks, type RunCheckRow } from "./run-checks-model.js";
import { useKeepFocusInDialog } from "./run-dialog-focus.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import { runStartDerived } from "./run-start-launch-view.js";
import { useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { pdfRunRequiresOcr } from "./run-start-pdfs.js";
import { effectiveLaunchModes, useRunStartInputPreview } from "./run-start-request-model.js";
import { retainedRerunDryRun } from "./run-start-rerun-model.js";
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

function useOneClickStart({ allowed, oneClickReady, modeKey }: { allowed: boolean; oneClickReady: boolean; modeKey: string }, submitRef: SubmitRef, { send, view }: Lifecycle) {
  const continuing = useRef(false);
  const explicit = useRef(false);
  const previousMode = useRef(modeKey);
  if (previousMode.current !== modeKey) {
    previousMode.current = modeKey;
    continuing.current = false;
    explicit.current = false;
  }
  const waiting = view.unattended === "waiting";
  useEffect(() => {
    if (!allowed) continuing.current = false;
    if (!waiting || (allowed && !oneClickReady)) return;
    if (allowed) submitRef.current?.();
    send({ type: "attend" });
  }, [allowed, waiting, oneClickReady, send, submitRef]);
  return { continuing, explicit };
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

export type RunStartDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden?: boolean;
  onFixCheck?: (section: string, target?: string) => void;
  catalog: readonly WorkflowCatalogEntry[];
  panelWorkflowId: string;
  actorId: string;
  onApplied?: (workflowId: string, count?: number, runId?: string, partitionDay?: string) => void;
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

function launchPermission({ open, hidden }: ReturnType<typeof lifecycleOptionsOf>, checks: Checks, lifecycle: Lifecycle, derived: ReturnType<typeof runStartDerived>) {
  const allowed = open && !hidden && checks.eligible;
  const oneClickAllowed = allowed && (lifecycle.snapshot === null || lifecycle.launchModes.state === "live" && !derived.gates.gates.modeBlocked);
  return { allowed, oneClickAllowed };
}

export function useRunStartDialog(props: RunStartDialogProps) {
  const { onFixCheck, rerun } = props;
  const options = lifecycleOptionsOf(props);
  const { open, hidden } = options;
  const submitRef = useRef<(() => void) | null>(null);
  const autoStart = useRef<(() => void) | null>(null);
  const currentMode = useRef<{ modes: Lifecycle["launchModes"]; planId: string | undefined } | undefined>(undefined);
  const rawLifecycle = useRunStartLifecycle(options, autoStart, currentMode);
  const preview = useRunStartInputPreview(rawLifecycle, rerun?.source);
  const lifecycle = { ...rawLifecycle, dryRun: retainedRerunDryRun(rawLifecycle.snapshot) ?? rawLifecycle.dryRun,
    launchModes: effectiveLaunchModes(rawLifecycle.launchModes, { ...rawLifecycle, preview }) };
  currentMode.current = { modes: lifecycle.launchModes, planId: lifecycle.plan?.startPlanId };
  const { isRerun, currentStage, workflow, openRowDrafts, send } = lifecycle;
  const typedOcr = openRowDrafts.some(offersOcrReadings);
  const checksStage = currentStage === "Start" || (!isRerun && currentStage === "Steps");
  const checks = useRunChecks(lifecycle.client, { workflowId: workflow?.workflowId, active: open && !hidden, prepare: checksStage, open, requiresOcr: requiresOcrOf(lifecycle, typedOcr) });
  const fixCheck = useFixedCheckFocus(checks, hidden, onFixCheck);
  const typedInputRef = useRef<HTMLTextAreaElement>(null);
  const { submissions } = preview;
  const openRows: readonly OpenStepRow[] = useMemo(() => openRowDrafts.map(({ row, form, draft }) => rowOpenFold(row, form, draft, { submissions })),
    [openRowDrafts, submissions]);
  const derived = runStartDerived({ lifecycle, checks, preview, openRows, typedOcr, typedInputRef });
  const { allowed, oneClickAllowed } = launchPermission(options, checks, rawLifecycle, derived);
  const oneClickReady = !derived.spreadsheetsReading && oneClickReadyOf(lifecycle, checks);
  useKeepFocusInDialog(lifecycle.drawn);
  const modeKey = JSON.stringify([rawLifecycle.launchModes, lifecycle.launchModes]);
  const { continuing, explicit } = useOneClickStart({ allowed: oneClickAllowed, oneClickReady, modeKey }, submitRef, lifecycle);
  const submit = !derived.dialogView.primary.enabled ? null : () => {
    try {
      const event = derived.dialogView.primary.event(derived.primaryInput);
      if (event.type === "start") continuing.current = allowed;
      explicit.current = event.type === "start" && lifecycle.view.unattended === undefined;
      send(event);
    } catch (caught) { lifecycle.setRequestProblem(caught instanceof Error ? caught.message : String(caught)); }
  };
  submitRef.current = submit;
  const refusable = canRefuseStart(options, explicit, checks, derived);
  const canContinue = allowed && continuing.current && !derived.gates.gates.modeBlocked;
  autoStart.current = canContinue ? submit : refusedStart(refusable && submit !== null, derived, send);
  useEnterToSubmit(lifecycle.drawn, derived.dialogView.onLastStage, submitRef);
  return { lifecycle, declaredLaunchModes: rawLifecycle.launchModes, checks, fixCheck, submit, ...derived };
}
