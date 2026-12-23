import { useRef, type RefObject } from "react";
import { useDashboardCommandBinding } from "../../state/client-context-model.js";
import { firstRunSetup } from "./run-access-model.js";
import type { RunCheckRow } from "./run-checks-model.js";
import type { Checks, Lifecycle, RunStartDialogProps } from "./run-start-dialog-model.js";

interface Review {
  readonly workflowId: string;
  readonly source: NonNullable<RunStartDialogProps["rerun"]>["source"] | undefined;
  readonly actorId: string;
  authority: object | undefined;
}
type View = Lifecycle["view"];
type ReviewView = Pick<View, "unattended"> & Readonly<{ recovery: Pick<View["recovery"], "state">; activity: Pick<View["activity"], "kind">; source: Pick<View["source"], "kind"> }>;
type ReviewLifecycle = Pick<Lifecycle, "workflowId" | "installed" | "currentStage" | "send"> & Readonly<{
  view: ReviewView;
  snapshot: Readonly<{ source: Readonly<{ workflow: string; runId: string; version: number }> }> | null;
}>;
type ReviewChecks = Pick<Checks, "readOnlyReason" | "state" | "prepareAfterFix" | "recheck">;
type ReviewProps = Pick<RunStartDialogProps, "open" | "hidden" | "settingsFix" | "rerun" | "actorId">;
type Visit = Review & { readonly check: string; returning: boolean };
type Recheck = { readonly check: string; reading: boolean };

function canOpenAccount({ currentStage, view, snapshot, workflowId }: ReviewLifecycle, rerun: RunStartDialogProps["rerun"]) {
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

function settleRecheck(rechecked: RefObject<Recheck | null>, open: boolean, state: ReviewChecks["state"]["state"]) {
  if (!open) rechecked.current = null;
  const pending = rechecked.current;
  if (pending === null) return;
  if (state === "checking") pending.reading = true;
  if (state === "checking" || !pending.reading) return;
  rechecked.current = null;
  if (!document.activeElement?.matches(".launch-dialog")) return;
  const { check } = pending;
  document.querySelector<HTMLElement>(`[data-run-check="${check}"], [data-check-result="${check}"], [data-check-result="other"]`)?.focus();
}

function held<Held extends Review>(previous: Held | null, current: Review): Held | null {
  if (previous?.workflowId !== current.workflowId || previous.source !== current.source || previous.actorId !== current.actorId) return null;
  if (current.authority === undefined) return previous;
  previous.authority ??= current.authority;
  return previous.authority === current.authority ? previous : null;
}

export function useRunCheckNavigation(checks: ReviewChecks, props: ReviewProps, lifecycle: ReviewLifecycle) {
  const { open, hidden, settingsFix, rerun, actorId } = props;
  const { workflowId, installed, view, send, currentStage } = lifecycle;
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const review: Review = { workflowId, source: rerun?.source, actorId, authority };
  const ready = open && !hidden && installed && checks.readOnlyReason === undefined && checks.state.state !== "checking";
  const visit = useRef<Visit | null>(null);
  const restored = useRef<Review | null>(open && currentStage === "Start" && rerun?.oneClick !== true ? review : null);
  const rechecked = useRef<Recheck | null>(null);
  const { recheck: readAgain } = checks;
  const recheck = readAgain === null ? null : (check?: string) => {
    rechecked.current = check === undefined ? null : { check, reading: false };
    readAgain();
  };
  const fixCheck = (item: RunCheckRow) => {
    if (!ready || item.fix === undefined || settingsFix === undefined) return;
    visit.current = { ...review, check: item.check, returning: false };
    if (view.unattended === "waiting") send({ type: "attend" });
    checks.prepareAfterFix();
    settingsFix.open(item.fix.section, item.fix.target);
  };
  const settleReview = () => {
    settleRecheck(rechecked, open, checks.state.state);
    visit.current = open ? held(visit.current, review) : null;
    restored.current = open && currentStage === "Start" && view.unattended !== "waiting" ? held(restored.current, review) : null;
    if (hidden && visit.current) visit.current.returning = true;
    if (!ready) return;
    if (visit.current !== null) {
      if (!visit.current.returning || visit.current.authority !== authority) return;
      visit.current.returning = false;
      focusReview(visit.current.check);
      return;
    }
    if (restored.current !== null || !canOpenAccount(lifecycle, rerun)) return;
    const missing = firstRunSetup(checks.state);
    if (missing !== undefined) fixCheck(missing);
  };
  const releaseReviewFocus = () => {
    rechecked.current = null;
    if (visit.current !== null) visit.current.returning = false;
  };
  return { fixCheck, recheck, releaseReviewFocus, settleReview };
}
