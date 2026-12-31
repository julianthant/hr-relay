import assert from "node:assert/strict";
import type { CommandAttemptView } from "../../../../src/dashboard/app/commands/command-outcome.js";
import { initialRunDialogState } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import { runDialogTransition } from "../../../../src/dashboard/surfaces/run-start/run-dialog-transition.js";
import type { LaunchGates, RunDialogEvent, RunDialogState, RunDialogStep } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { RerunValuesRequestSchema, RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanWire } from "../../../../src/models/dashboard/start-plan.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../src/models/failures/error-catalog.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";

export const FP = "fingerprint-now";
export const OLD = "fingerprint-before";
export const HASH = "a".repeat(64);
export const DIGEST = "b".repeat(64);
const ACTOR = "local-operator";
export const WORKFLOW = "person-lookup";
export const RERUN = RerunValuesRequestSchema.parse({ runId: "22222222-2222-4222-8222-222222222222", expectedVersion: 3 });
const FINGERPRINTS = { descriptorFingerprint: HASH, configFingerprint: HASH, ingressSchemaHash: HASH, canonicalInputSchemaHash: HASH, inputFingerprint: HASH };
export const PLAN_A = "5a000000-0000-4000-8000-000000000001";
export const PLAN_B = "5a000000-0000-4000-8000-000000000002";

export function plan(startPlanId: string, extra: Record<string, unknown> = {}): StartPlanWire {
  return StartPlanWireSchema.parse({ wireVersion: 1, startPlanId, workflowId: WORKFLOW, expectedVersion: 4, expiresAt: "2026-08-26T21:47:03.000Z",
    dryRun: false, priority: "interactive", plannedBy: ACTOR, configSnapshotId: "c0000000-0000-4000-8000-000000000001", fingerprints: FINGERPRINTS,
    planned: [{ logicalKey: "entry:1", title: "Ada Lovelace", matchKey: "eid:E1234567" }], refused: [], ...extra });
}
export const REQUEST = StartPlanRequestSchema.parse({ workflowId: WORKFLOW, submissions: [{ eid: "10812345" }], dryRun: false, browserMode: "headless", captureBrowserScreenshots: false });
export const EXPIRY_REQUEST = StartPlanRequestSchema.parse({ ...REQUEST, submissions: [{ eid: "10812346" }] });
export function command(startPlanId: string, commandId = "c1000000-0000-4000-8000-000000000001") {
  return StartCommandRequestSchema.parse({ commandId, requestedAt: "2026-08-26T21:40:00.000Z", requestedBy: ACTOR, source: "run-start",
    family: "start", type: "start-run", target: { workflowId: WORKFLOW, startPlanId, expectedVersion: 4 }, payload: FINGERPRINTS });
}
export const SNAPSHOT = RerunValuesSnapshotSchema.parse({ source: { runId: RERUN.runId, version: RERUN.expectedVersion, workflow: WORKFLOW,
  descriptorVersion: 1, contractFingerprint: HASH, outcome: "done", dryRun: false, priority: "interactive", browserMode: "headless" }, sourceInput: { state: "unavailable", reason: "protected" }, steps: [], values: [], transactions: [] });
export const RERUN_PLAN_SOURCE = { runId: RERUN.runId, expectedVersion: RERUN.expectedVersion, intent: "rerun", selectedStepKeys: ["save"] };
export const REPEAT = { nodeId: "save-row", taskId: "ucpath/save-row", system: "ucpath", businessKeyDigest: HASH, writeIntentId: "d1000000-0000-4000-8000-000000000001", evidenceDigest: HASH };
export const NO_WARNING = RerunWarningWireSchema.parse({ workflowId: WORKFLOW, rerun: { source: RERUN_PLAN_SOURCE, warnings: [], warningDigest: DIGEST } });
export const WARNING = RerunWarningWireSchema.parse({ workflowId: WORKFLOW, rerun: { source: RERUN_PLAN_SOURCE, warnings: [REPEAT], warningDigest: DIGEST } });
const PARSED_ANSWER = CommandResultSchema.parse({ state: "confirmation-required", commandId: "c1000000-0000-4000-8000-000000000001", warningDigest: HASH, message: "Confirm the repeat." });
if (PARSED_ANSWER.state !== "confirmation-required") throw new Error("the answer fixture must ask for confirmation");
export const ANSWER = PARSED_ANSWER;
export const applied = (commandId: string) => CommandResultSchema.parse({ state: "applied", commandId,
  affectedTargets: [{ family: "start", workflowId: WORKFLOW, startPlanId: PLAN_A, expectedVersion: 4 }] });
export const feedback = formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {}));
export const authorityText = formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_AUTHORITY_REPLACED", {})).text;

export const LAST: LaunchGates = { next: null, inputBlocked: false, stepsBlocked: false, optionsBlocked: false, rerunInputBlocked: false, checksBlocked: false, referencesUnavailable: false, omissionMismatch: false, plannedCount: 1 };
export const gates = (patch: Partial<LaunchGates> = {}): LaunchGates => ({ ...LAST, ...patch });
export const at = (patch: Partial<RunDialogState>): RunDialogState => ({ ...initialRunDialogState, ...patch });
export const rerunReady = (load: Partial<{ warning: typeof WARNING; warningFor: string; acknowledgment: string }> = {}) =>
  ({ kind: "rerun", request: RERUN, load: { state: "ready", snapshot: SNAPSHOT, ...load } }) as const;
export const shownA = { for: FP, plan: plan(PLAN_A), request: REQUEST, expired: false };
export const startEvent = (patch: Partial<LaunchGates> = {}, authority: "ok" | "replaced" = "ok", prepared: string[] = []): RunDialogEvent => ({
  type: "start", gates: gates(patch), authority: { state: authority }, planRequest: () => REQUEST,
  prepare: p => { prepared.push(p.startPlanId); return command(p.startPlanId, "c2000000-0000-4000-8000-000000000002"); },
});
export const submitting = (extra: Partial<{ expiryRequest: typeof REQUEST; plannedCount: number; for: string; request: number }> = {}) =>
  ({ kind: "submitting", request: 7, for: FP, command: command(PLAN_A), expiryRequest: REQUEST, plannedCount: 1, ...extra }) as const;

export function moved(state: RunDialogState, event: RunDialogEvent, fingerprint = FP): Extract<RunDialogStep, { next: unknown }> {
  const result = runDialogTransition(state, event, fingerprint);
  if ("refused" in result) assert.fail(`refused ${result.refused} for ${event.type}`);
  return result;
}
export const refusal = (state: RunDialogState, event: RunDialogEvent, fingerprint = FP) => {
  const result = runDialogTransition(state, event, fingerprint);
  return "refused" in result ? result.refused : undefined;
};
export const kinds = (result: Extract<RunDialogStep, { next: unknown }>) => result.effects.map(effect => effect.kind);
export const settled = (view: CommandAttemptView, reply?: typeof ANSWER): RunDialogEvent => ({ type: "submit-settled", request: 7, view, ...(reply === undefined ? {} : { reply }) });
