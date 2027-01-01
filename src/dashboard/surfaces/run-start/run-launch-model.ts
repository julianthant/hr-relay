import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { LAUNCH_CLEARED, useViewNavigation, useViewState } from "../../app/navigation/view-route-model.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StartCommandRequestSchema, CommandIdentityConflictError, type DashboardCommandRequest, type BulkRunCommandOutcome, type CommandResult } from "../../../rules/commands/commands.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { RerunValuesSnapshotSchema, type RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { DashboardClient } from "../../client/index.js";
import { launchPlanIdentityMismatch, previewPlan } from "./run-launch-plan-check.js";
import { verifyRunLaunchReadback, type launchReceipt, type LaunchVerificationPlan } from "./run-launch-readback.js";
import { START_DOOR_ABSENCE } from "./run-start-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import type { WorkflowBootstrapPrimitive } from "../shell/shell-model.js";
import { RUN_START_DOOR_ID, restoreDashboardTakeoverFocus } from "../../app/dashboard-app-model.js";
import type { RerunValuesRequestSchema } from "../../../models/dashboard/rerun-values.js";
import type { z } from "zod";
export type RerunLaunchSource = z.infer<typeof RerunValuesRequestSchema> & { readonly label?: string; readonly traceId?: string };
type RerunApproval = { source: RerunLaunchSource; authority: object | undefined; origin: ReturnType<typeof useViewNavigation> };
type RerunDraft = { source: RerunLaunchSource; text: string; authority: object | undefined };

export function sameRerun(left: RerunLaunchSource | undefined, right: RerunLaunchSource | undefined): boolean {
  return left !== undefined && left.runId === right?.runId && left.expectedVersion === right.expectedVersion;
}

function draftTextFor(draft: RerunDraft | undefined, source: RerunLaunchSource | undefined, authority: object | undefined): string | undefined {
  return draft?.authority === authority && sameRerun(draft?.source, source) ? draft?.text : undefined;
}

function keepsApproval(approval: RerunApproval, navigation: RerunApproval["origin"], authority: object | undefined, allowed: boolean): boolean {
  if (!allowed || approval.authority !== authority) return false;
  if (navigation === approval.origin) return true;
  return navigation?.start === true && sameRerun(approval.source, navigation.view.launchRerun);
}

export function useRunLaunch(initialOpen: boolean, mainRegionId: string, authority?: object, settingsOpen = false) {
  const navigation = useViewNavigation();
  const [localOpen, setLocalOpen] = useState(initialOpen);
  const open = navigation?.start ?? localOpen;
  const allowOneClick = useDashboardReadOnlyReason() === undefined && !settingsOpen;
  const [oneClick, setOneClick] = useState<RerunApproval>();
  if (oneClick !== undefined && !keepsApproval(oneClick, navigation, authority, allowOneClick)) setOneClick(undefined);
  const routeSetStart = navigation?.setStart;
  const routeUpdate = navigation?.update;
  const setOpen = useCallback((next: boolean) => {
    if (!next) setOneClick(undefined);
    if (routeSetStart === undefined || routeUpdate === undefined) { setLocalOpen(next); return; }
    if (!next) routeUpdate(LAUNCH_CLEARED, "replace");
    routeSetStart(next);
  }, [routeSetStart, routeUpdate]);
  const [routedRerunSource, setRerunSource] = useViewState("launchRerun", undefined);
  const [rerunDraft, setRerunDraft] = useState<RerunDraft>();
  const rerunKey = routedRerunSource === undefined ? undefined : JSON.stringify(routedRerunSource);
  const rerunSource = useMemo(() => rerunKey === undefined ? undefined : JSON.parse(rerunKey) as RerunLaunchSource, [rerunKey]);
  const launcher = useRef<HTMLElement | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const rememberLauncher = useCallback(() => {
    launcher.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);
  const openStart = useCallback(() => {
    launcher.current = null;
    setOneClick(undefined);
    setRerunSource(undefined);
    setOpen(true);
  }, [setOpen, setRerunSource]);
  const openRerun = useCallback((source: RerunLaunchSource, text?: string, inOneClick = false) => {
    rememberLauncher();
    setOneClick(allowOneClick && inOneClick ? { source, authority, origin: navigation } : undefined);
    setRerunDraft(text === undefined ? undefined : { source, text, authority });
    if (navigation?.view.launchStage !== undefined) navigation.update({ launchStage: undefined }, "replace");
    setRerunSource(source);
    setOpen(true);
  }, [rememberLauncher, setOpen, setRerunSource, authority, allowOneClick, navigation]);
  const closeFocus = useCallback((event: Event) => {
    event.preventDefault();
    if (!mounted.current) return;
    if (launcher.current?.isConnected) launcher.current.focus();
    else restoreDashboardTakeoverFocus(document, RUN_START_DOOR_ID, mainRegionId);
  }, [mainRegionId]);
  const rerunInputText = draftTextFor(rerunDraft, rerunSource, authority);
  const rerunInOneClick = allowOneClick && open && sameRerun(oneClick?.source, rerunSource);
  return { open, setOpen, openStart, rerunInOneClick, openRerun, rerunSource, rerunInputText, closeFocus, rememberLauncher };
}

export function launchWorkflows(workflows: readonly WorkflowBootstrapPrimitive[]): readonly RunStartWorkflow[] {
  return workflows.map((entry) => ({ workflowId: String(entry.id), label: entry.label, categoryId: entry.categoryId,
    role: entry.role, icon: entry.icon, code: entry.code, ...(entry.start.summary === undefined ? {} : { summary: entry.start.summary }),
    enqueue: entry.start.enqueue, version: entry.start.version, steps: entry.start.steps,
    ...(entry.start.rows === undefined ? {} : { rows: entry.start.rows }),
    ...(entry.start.uploadRun === undefined ? {} : { uploadRun: entry.start.uploadRun }),
    ...(entry.start.launchModes.state === "live" ? {} : { launchHold: entry.start.launchModes }),
    requiredWorkbookFields: entry.start.requiredWorkbookFields,
    workbookReference: entry.start.workbookReference,
    workbookCheck: entry.start.workbookCheck,
    inputRun: entry.start.inputRun === undefined ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] }
      : { state: "present", surface: entry.start.inputRun } }));
}
const UNSAFE_PATH_KEYS = ["__proto__", "constructor", "prototype"];

function prefillChild(target: Record<string, JsonValue>, key: string): Record<string, JsonValue> {
  if (!Object.hasOwn(target, key)) target[key] = {};
  const child = target[key];
  if (child === null || Array.isArray(child) || typeof child !== "object") throw new Error("RERUN_PREFILL_PATH_CONFLICT");
  return child as Record<string, JsonValue>;
}

function assignPrefill(root: Record<string, JsonValue>, path: string, value: JsonValue): void {
  const keys = path.split(".");
  let target = root;
  for (const [position, key] of keys.entries()) {
    if (UNSAFE_PATH_KEYS.includes(key)) throw new Error("RERUN_PREFILL_PATH_INVALID");
    if (position < keys.length - 1) {
      target = prefillChild(target, key);
      continue;
    }
    if (Object.hasOwn(target, key)) throw new Error("RERUN_PREFILL_PATH_CONFLICT");
    target[key] = structuredClone(value);
  }
}

function checkPrefillSteps(snapshot: RerunValuesSnapshot, selectedStepKeys: readonly string[]): void {
  if (new Set(selectedStepKeys).size !== selectedStepKeys.length
    || selectedStepKeys.some((key) => !snapshot.steps.some((step) => step.key === key))) throw new Error("RERUN_PREFILL_STEP_INVALID");
}

export function prefillRerun(input: RerunValuesSnapshot, options: Readonly<{
  selectedValueIndexes: readonly number[]; selectedStepKeys: readonly string[];
  dryRun: boolean; browserMode: "headless" | "headed"; captureBrowserScreenshots: boolean;
}>): StartPlanRequest {
  const snapshot = RerunValuesSnapshotSchema.parse(input);
  const submission: Record<string, JsonValue> = {};
  const omissionFacts: Record<string, Record<string, JsonValue>> = {};
  const copiedFrom = [];
  for (const index of options.selectedValueIndexes) {
    const candidate = snapshot.values[index];
    if (candidate?.state !== "available") throw new Error("RERUN_PREFILL_VALUE_UNAVAILABLE");
    const target = candidate.targetStepKey === undefined ? submission : (omissionFacts[candidate.targetStepKey] ??= {});
    assignPrefill(target, candidate.targetFieldPath, candidate.value);
    copiedFrom.push({ nodeId: candidate.nodeId, fieldPath: candidate.fieldPath, targetFieldPath: candidate.targetFieldPath,
      ...(candidate.targetStepKey === undefined ? {} : { targetStepKey: candidate.targetStepKey }) });
  }
  checkPrefillSteps(snapshot, options.selectedStepKeys);
  return StartPlanRequestSchema.parse({ workflowId: snapshot.source.workflow, submissions: [submission],
    dryRun: options.dryRun, browserMode: options.browserMode, captureBrowserScreenshots: options.captureBrowserScreenshots,
    selectedStepKeys: options.selectedStepKeys, rerunSource: { runId: snapshot.source.runId,
      expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys: options.selectedStepKeys, copiedFrom },
    ...(Object.keys(omissionFacts).length === 0 ? {} : { stepOmissions: Object.entries(omissionFacts).map(([step, facts]) => ({ step, facts })) }) });
}

export function createRunLaunchService(client: Pick<DashboardClient, "rerunValues" | "previewRerunWarnings" | "submitStartPlan" | "dashboardDay" | "itemAttemptHistory">, actorId: string,
  identity?: { uuid(): string; now(): string }) {
  const preview = (input: unknown) => previewPlan(client, actorId, input);
  return Object.freeze({
    openRerun: (input: unknown) => client.rerunValues(input), prefill: prefillRerun, preview,
    previewWarnings: (input: unknown) => client.previewRerunWarnings(input),
    acknowledge(input: unknown, proposed: unknown) {
      const request = StartPlanRequestSchema.parse(input);
      const plan = StartPlanWireSchema.parse(proposed);
      if (plan.rerun === undefined || request.rerunSource === undefined || plan.workflowId !== request.workflowId
        || canonicalJsonStringify(plan.rerun.source) !== canonicalJsonStringify(request.rerunSource)) throw new Error("RERUN_ACK_SOURCE_MISMATCH");
      return preview({ ...request, warningAcknowledgment: plan.rerun.warningDigest });
    },
    prepareFinal(input: unknown) {
      if (identity === undefined) throw new Error("RUN_LAUNCH_AUTHORITY_UNAVAILABLE");
      const plan = StartPlanWireSchema.parse(input);
      if (plan.plannedBy !== actorId) throw launchPlanIdentityMismatch();
      return StartCommandRequestSchema.parse({ commandId: identity.uuid(), requestedAt: identity.now(), requestedBy: actorId,
        source: "run-start", family: "start", type: "start-run", target: { workflowId: plan.workflowId,
          startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
    },
    submit(input: unknown, binding: DashboardCommandBinding, plan?: LaunchVerificationPlan, publish?: (outcome: CommandOutcome) => void) {
      const command = StartCommandRequestSchema.parse(input);
      const options = { scope: binding.scope, readback: async (request: DashboardCommandRequest, reply: CommandResult | BulkRunCommandOutcome) => {
        if (request.family !== "start" || !("state" in reply)) return { state: "mismatch" as const, evidence: reply };
        return verifyRunLaunchReadback(client, request, reply, plan);
      }, ...(publish === undefined ? {} : { publish }) };
      const retained = binding.executor.retainedAttempts().find(attempt => attempt.request.commandId === command.commandId);
      if (retained !== undefined && canonicalJsonStringify(retained.request) !== canonicalJsonStringify(command)) throw new CommandIdentityConflictError();
      return retained === undefined ? binding.executor.execute(command, options) : binding.executor.replay(command.commandId, options);
    },
  });
}

export function runLaunchAppliedToast({ count, rerun, receipt }: Readonly<{ count: number; rerun: boolean; receipt: ReturnType<typeof launchReceipt> }>) {
  if (receipt === "interrupted") return { tone: "warning" as const, title: count === 1 ? "The worker could not start" : "A worker could not start" };
  if (receipt === "recorded") return { tone: "info" as const, title: "Start recorded" };
  if (rerun) return { tone: "success" as const, title: "Rerun queued" };
  if (receipt === "queued") return { tone: "success" as const, title: count === 1 ? "Run queued" : `${String(count)} runs queued` };
  return { tone: "success" as const, title: count === 1 ? "Run started" : `${String(count)} runs started` };
}
