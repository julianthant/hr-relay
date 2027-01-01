import { z } from "zod";
import { DiagnosticSafetyVersionSchema } from "../trust/failure.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { WriteParkCodeSchema } from "../../rules/write-safety/write-safety-primitives.js";
import {
  CommandIdSchema,
  EvidenceReceiptIdSchema,
  FailureIdSchema,
  FingerprintSchema,
  GateIdSchema,
  IsoInstantSchema,
  NodeIdSchema,
  PositiveIntSchema,
  WorkerIdSchema,
  WriteIntentIdSchema,
} from "../../rules/identity/ids.js";
import { VerdictKeySchema } from "../workflow/presentation.js";
import type { DependencyRecord } from "../../rules/workflow/dependencies.js";
import { GateSourceKindSchema } from "../workflow/gates.js";
import { RunOutcomeSchema, RequeueCauseSchema } from "./lifecycle-vocabulary.js";

type RunOutcome = z.infer<typeof RunOutcomeSchema>;

export const RunStateSchema = z.enum([
  "queued",
  "claimed",
  "validating",
  "running",
  "parked-gate",
  "parked-write",
  "terminal",
]);
export type RunState = z.infer<typeof RunStateSchema>;

const ClaimFields = {
  workerId: WorkerIdSchema,
  claimedAt: IsoInstantSchema,
  heartbeatAt: IsoInstantSchema,
} as const;

export const RunLifecycleSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("queued"),
    notBefore: IsoInstantSchema.optional(),
    requeuedFrom: RequeueCauseSchema.optional(),
  }),
  z.strictObject({ state: z.literal("claimed"), ...ClaimFields }),
  z.strictObject({ state: z.literal("validating"), ...ClaimFields }),
  z.strictObject({
    state: z.literal("running"),
    ...ClaimFields,
    currentNodeId: NodeIdSchema.optional(),
  }),
  z.strictObject({
    state: z.literal("parked-gate"),
    gateId: GateIdSchema,
    parkedAt: IsoInstantSchema,
    resumeAt: NodeIdSchema,
    sourceBinding: z.strictObject({
      kind: GateSourceKindSchema,
      sourceId: z.string().min(1),
      correlationKey: z.string().min(1),
      correlationDigest: FingerprintSchema,
      eventSchemaHash: FingerprintSchema,
      resultSchemaHash: FingerprintSchema,
      attempt: PositiveIntSchema,
      parkedVersion: PositiveIntSchema,
    }).optional(),
  }),
  z.strictObject({
    state: z.literal("parked-write"),
    writeIntentId: WriteIntentIdSchema,
    intentGeneration: PositiveIntSchema,
    parkedAt: IsoInstantSchema,
    code: WriteParkCodeSchema,
    message: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("terminal"),
    outcome: RunOutcomeSchema,
    launchFailure: z.strictObject({
      commandId: CommandIdSchema,
      queuedVersion: z.literal(1),
      reason: z.enum(["spawn-failed", "ready-timeout", "exited-before-ready", "preflight-refused"]),
    }).optional(),
    endedAt: IsoInstantSchema,
    failureId: FailureIdSchema.optional(),
    errorSummary: z.string().min(1).optional(),
    diagnosticSafetyVersion: DiagnosticSafetyVersionSchema.optional(),
    verdict: VerdictKeySchema.optional(),
    evidenceReceiptId: EvidenceReceiptIdSchema.optional(),
  }),
]).superRefine((lifecycle, context) => {
  if (lifecycle.state !== "terminal") return;
  if (lifecycle.launchFailure !== undefined && (lifecycle.outcome !== "interrupted" || lifecycle.evidenceReceiptId !== undefined
    || lifecycle.verdict !== undefined || lifecycle.errorSummary !== undefined || lifecycle.diagnosticSafetyVersion !== undefined)) {
    context.addIssue({ code: "custom", path: ["launchFailure"], message: "a failed launch cannot carry worker evidence" });
  }
  if (lifecycle.outcome === "failed" && lifecycle.failureId === undefined) {
    context.addIssue({
      code: "custom",
      path: ["failureId"],
      message: "a failed run must name its structured failure record",
    });
  }
  if (lifecycle.outcome !== "failed" && lifecycle.failureId !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["failureId"],
      message: `outcome ${lifecycle.outcome} cannot carry a failure record`,
    });
  }
});
export type RunLifecycle = z.infer<typeof RunLifecycleSchema>;

const ClaimedRunStateSchema = z.enum(["claimed", "validating", "running"]);
type ClaimedRunState = z.infer<typeof ClaimedRunStateSchema>;

export function isClaimedRunState(state: RunState): state is ClaimedRunState {
  return ClaimedRunStateSchema.safeParse(state).success;
}

export function isTerminalRunState(lifecycle: RunLifecycle): boolean {
  return lifecycle.state === "terminal";
}

const LEGAL_RUN_TRANSITIONS: ReadonlyMap<RunState, readonly RunState[]> = new Map([
  ["queued", ["queued", "claimed", "parked-write", "terminal"]],
  ["claimed", ["claimed", "validating", "parked-write", "queued", "terminal"]],
  ["validating", ["validating", "running", "parked-write", "queued", "terminal"]],
  ["running", ["running", "parked-gate", "parked-write", "queued", "terminal"]],
  ["parked-gate", ["parked-gate", "queued", "terminal"]],
  ["parked-write", ["parked-write", "queued", "terminal"]],
  ["terminal", ["queued"]],
]);

const TERMINAL_RUN_REQUEUES = Object.freeze({
  "interrupted-requeue": Object.freeze(["interrupted"] as const),
  "delegation-refresh-reopen": Object.freeze(["done", "failed"] as const),
});

function terminalTransitionViolation(from: Extract<RunLifecycle, { state: "terminal" }>, refresh?: RunDelegationRefresh): string | undefined {
  if (from.launchFailure !== undefined) return "a failed launch requires a new attempt";
  const requeues: Readonly<Record<keyof typeof TERMINAL_RUN_REQUEUES, readonly RunOutcome[]>> = TERMINAL_RUN_REQUEUES;
  if (requeues["delegation-refresh-reopen"].includes(from.outcome)) {
    if (refresh?.phase !== "waiting") {
      return `a ${from.outcome} run is final; only an interrupted run may be requeued, or a done or failed parent reopened with a waiting delegation refresh`;
    }
  } else if (!requeues["interrupted-requeue"].includes(from.outcome)) {
    return `a ${from.outcome} run is final; only an interrupted run may be requeued`;
  }
  return undefined;
}

export function runTransitionViolation(from: RunLifecycle, to: RunLifecycle,
  target?: Readonly<{ delegationRefresh?: RunDelegationRefresh }>): string | undefined {
  if (canonicalJsonStringify(from) === canonicalJsonStringify(to)) return undefined;
  const allowed = LEGAL_RUN_TRANSITIONS.get(from.state);
  if (allowed === undefined) return `unknown run state ${from.state}`;
  if (!allowed.includes(to.state)) {
    return `${from.state} cannot transition to ${to.state}; legal next states are ${allowed.join(", ")}`;
  }
  if (to.state === "terminal" && to.launchFailure !== undefined) {
    return from.state === "queued" ? undefined : "only a queued run can fail before launch";
  }
  if (from.state === "terminal") return terminalTransitionViolation(from, target?.delegationRefresh);
  if (from.state === "queued" && to.state === "terminal"
    && !["cancelled", "discarded", "superseded"].includes(to.outcome)) {
    return `a queued run cannot end as ${to.outcome} without being claimed first`;
  }
  return undefined;
}

type DelegationDependencyState = DependencyRecord["state"];
const LEGAL_DELEGATION_DEPENDENCY_TRANSITIONS: ReadonlyMap<DelegationDependencyState, readonly DelegationDependencyState[]> = new Map([
  ["active", ["satisfied", "failed", "cancelled"]],
  ["failed", ["active"]],
  ["cancelled", ["active"]],
  ["satisfied", []],
]);

export function delegationDependencyTransitionViolation(from: DelegationDependencyState, to: DelegationDependencyState): string | undefined {
  const allowed = LEGAL_DELEGATION_DEPENDENCY_TRANSITIONS.get(from) ?? [];
  if (allowed.includes(to)) return undefined;
  return allowed.length === 0 ? `a ${from} delegation member is final`
    : `a ${from} delegation member cannot become ${to}; legal next states are ${allowed.join(", ")}`;
}

export const RunDelegationRefreshSchema = z.strictObject({
  commandId: CommandIdSchema,
  nodeId: NodeIdSchema,
  phase: z.enum(["waiting", "settled"]),
  retryCommandIds: z.array(CommandIdSchema).min(1),
}).refine(value => new Set(value.retryCommandIds).size === value.retryCommandIds.length,
  { message: "delegation refresh retries must be unique" });
type RunDelegationRefresh = z.infer<typeof RunDelegationRefreshSchema>;
