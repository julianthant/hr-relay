import { ProtectedInputBindingsSchema, valueFreeProtectedInput } from "../write-safety/protected-input.js";
import { z } from "zod";
import { RunCompletionSchema } from "./completion.js";
import { DiagnosticSafetyVersionSchema } from "../trust/failure.js";
import { JsonValueSchema, canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { WriteParkCodeSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { RunDisplayNameSchema } from "./display-name.js";
import {
  CommandIdSchema,
  EvidenceReceiptIdSchema,
  FailureIdSchema,
  FingerprintSchema,
  GateIdSchema,
  IsoInstantSchema,
  NodeIdSchema,
  NonNegativeIntSchema,
  PositiveIntSchema,
  WorkerIdSchema,
  WriteIntentIdSchema,
  RunSessionIdSchema,
} from "../../rules/identity/ids.js";
import { AppVersionSchema } from "../dashboard/primitives.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { VerdictKeySchema } from "../workflow/presentation.js";
import { PredecessorRunEnvelopeSchema, RunEnvelopeSchema } from "./envelope.js";
import type { DependencyRecord } from "../../rules/workflow/dependencies.js";

export const RunOutcomeSchema = z.enum([
  "done",
  "failed",
  "cancelled",
  "discarded",
  "interrupted",
  "superseded",
]);
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

export const RequeueCauseSchema = z.enum(["reassign", "bump", "recovery", "provider-capacity"]);
export type RequeueCause = z.infer<typeof RequeueCauseSchema>;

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
      kind: z.enum(["workflow", "external"]),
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
    endedAt: IsoInstantSchema,
    failureId: FailureIdSchema.optional(),
    errorSummary: z.string().min(1).optional(),
    diagnosticSafetyVersion: DiagnosticSafetyVersionSchema.optional(),
    verdict: VerdictKeySchema.optional(),
    evidenceReceiptId: EvidenceReceiptIdSchema.optional(),
  }),
]).superRefine((lifecycle, context) => {
  if (lifecycle.state !== "terminal") return;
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

export const ClaimedRunStateSchema = z.enum(["claimed", "validating", "running"]);
export type ClaimedRunState = z.infer<typeof ClaimedRunStateSchema>;

export function isClaimedRunState(state: RunState): state is ClaimedRunState {
  return ClaimedRunStateSchema.safeParse(state).success;
}

export function isTerminalRunState(lifecycle: RunLifecycle): boolean {
  return lifecycle.state === "terminal";
}

const LEGAL_RUN_TRANSITIONS: ReadonlyMap<RunState, readonly RunState[]> = new Map([
  ["queued", ["queued", "claimed", "terminal"]],
  ["claimed", ["claimed", "validating", "parked-write", "queued", "terminal"]],
  ["validating", ["validating", "running", "parked-write", "queued", "terminal"]],
  ["running", ["running", "parked-gate", "parked-write", "queued", "terminal"]],
  ["parked-gate", ["parked-gate", "queued", "terminal"]],
  ["parked-write", ["parked-write", "queued", "terminal"]],
  ["terminal", ["queued"]],
]);

export const TERMINAL_RUN_REQUEUES = Object.freeze({
  "interrupted-requeue": Object.freeze(["interrupted"] as const),
  "delegation-refresh-reopen": Object.freeze(["done", "failed"] as const),
});

export function runTransitionViolation(from: RunLifecycle, to: RunLifecycle,
  target?: Readonly<{ delegationRefresh?: RunDelegationRefresh }>): string | undefined {
  if (canonicalJsonStringify(from) === canonicalJsonStringify(to)) return undefined;
  const allowed = LEGAL_RUN_TRANSITIONS.get(from.state);
  if (allowed === undefined) return `unknown run state ${from.state}`;
  if (!allowed.includes(to.state)) {
    return `${from.state} cannot transition to ${to.state}; legal next states are ${allowed.join(", ")}`;
  }
  if (from.state === "terminal") {
    const requeues: Readonly<Record<keyof typeof TERMINAL_RUN_REQUEUES, readonly RunOutcome[]>> = TERMINAL_RUN_REQUEUES;
    if (requeues["delegation-refresh-reopen"].includes(from.outcome)) {
      if (target?.delegationRefresh?.phase !== "waiting") {
        return `a ${from.outcome} run is final; only an interrupted run may be requeued, or a done or failed parent reopened with a waiting delegation refresh`;
      }
    } else if (!requeues["interrupted-requeue"].includes(from.outcome)) {
      return `a ${from.outcome} run is final; only an interrupted run may be requeued`;
    }
  }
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

export const RunInputStorageSchema = z.strictObject({
  workbookReferences: z.array(SchemaBoundCanonicalValueSchema).optional(),
  raw: JsonValueSchema,
  parsed: SchemaBoundCanonicalValueSchema.extend({protectedBindings:ProtectedInputBindingsSchema}).superRefine((parsed, context) => {
    try { valueFreeProtectedInput(parsed.value, parsed.protectedBindings); }
    catch (error) { context.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) }); }
  }),
  ingressSchemaHash: FingerprintSchema,
});
export type RunInputStorage = z.infer<typeof RunInputStorageSchema>;

const RequestedPauseSchema = z.strictObject({ state: z.literal("requested"), commandId: z.uuid(), requestedAt: IsoInstantSchema });
const SettledPauseSchema = RequestedPauseSchema.extend({ state: z.literal("paused"), pausedAt: IsoInstantSchema });
export const RunPauseOriginSchema = z.enum(["operator", "shutdown", "sign-out"]);
export const RunPauseSchema = z.discriminatedUnion("state", [
  RequestedPauseSchema.extend({ origin: RunPauseOriginSchema }),
  SettledPauseSchema.extend({ origin: RunPauseOriginSchema }),
]);
export type RunPause = z.infer<typeof RunPauseSchema>;

export const RunDelegationRefreshSchema = z.strictObject({
  commandId: CommandIdSchema,
  nodeId: NodeIdSchema,
  phase: z.enum(["waiting", "settled"]),
  retryCommandIds: z.array(CommandIdSchema).min(1),
}).refine(value => new Set(value.retryCommandIds).size === value.retryCommandIds.length,
  { message: "delegation refresh retries must be unique" });
export type RunDelegationRefresh = z.infer<typeof RunDelegationRefreshSchema>;

const RunRecordBaseSchema = z.strictObject({
  envelope: RunEnvelopeSchema,
  input: RunInputStorageSchema,
  lifecycle: RunLifecycleSchema,
  claimGeneration: NonNegativeIntSchema,
  cancelRequested: z.literal(true).optional(),
  cancelSummary: z.string().min(1).optional(),
  pause: z.discriminatedUnion("state", [RequestedPauseSchema, SettledPauseSchema]).optional(),
  delegationRefresh: RunDelegationRefreshSchema.optional(),
  displayName: RunDisplayNameSchema.optional(),
  appVersion: AppVersionSchema.optional(),
  runNumber: PositiveIntSchema.optional(),
  sessionId: RunSessionIdSchema.optional(),
  version: PositiveIntSchema,
  createdAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
});
type RefinedRunRecord = Omit<z.infer<typeof RunRecordShapeSchema>, "envelope"> & { envelope: { enqueuedAt: string } };
function refineRunRecord(record: RefinedRunRecord, context: z.RefinementCtx): void {
  if (Date.parse(record.updatedAt) < Date.parse(record.createdAt)) {
    context.addIssue({ code: "custom", path: ["updatedAt"], message: "run record updatedAt precedes createdAt" });
  }
  if (record.createdAt !== record.envelope.enqueuedAt && record.version === 1) {
    context.addIssue({
      code: "custom",
      path: ["createdAt"],
      message: "a newly enqueued run record is created at the moment it is enqueued",
    });
  }
  refineRunCompletion(record, context);
  if (!isClaimedRunState(record.lifecycle.state) || !("heartbeatAt" in record.lifecycle)) return;
  if (record.claimGeneration === 0) {
    context.addIssue({
      code: "custom",
      path: ["claimGeneration"],
      message: `a ${record.lifecycle.state} run must have been claimed at least once`,
    });
  }
  if (Date.parse(record.lifecycle.heartbeatAt) < Date.parse(record.envelope.enqueuedAt)) {
    context.addIssue({
      code: "custom",
      path: ["lifecycle", "heartbeatAt"],
      message: "a claim heartbeat cannot predate the run's enqueue",
    });
  }
}
function refineRunCompletion(run: RefinedRunRecord, context: z.RefinementCtx): void {
  if (run.delegationRefresh?.phase === "waiting" && run.lifecycle.state !== "queued"
    && !(run.lifecycle.state === "terminal" && !["done", "failed"].includes(run.lifecycle.outcome))) {
    context.addIssue({ code: "custom", path: ["delegationRefresh"], message: "a waiting delegation refresh cannot execute or complete" });
  }
  const completion = run.completion;
  const settled = run.lifecycle.state === "terminal" && ["done", "failed"].includes(run.lifecycle.outcome);
  if (settled !== (completion !== undefined)) {
    context.addIssue({ code: "custom", path: ["completion"], message: "done/failed requires completion; other states cannot carry it" });
    return;
  }
  if (completion === undefined) return;
  if (run.version < completion.expectedVersion + 1 || Number(run.claimGeneration) !== Number(completion.claim.claimGeneration)
    || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== completion.kind
    || run.lifecycle.endedAt !== completion.authorizedAt
    || (run.version === completion.expectedVersion + 1 && run.updatedAt !== completion.authorizedAt)
    || (completion.kind === "failed" && run.lifecycle.failureId !== completion.failureId)) {
    context.addIssue({ code: "custom", path: ["completion"], message: "completion does not bind the exact terminal consequence" });
  }
}

const RunRecordShapeSchema = RunRecordBaseSchema.extend({ completion: RunCompletionSchema.optional() });
export const RunRecordSchema = RunRecordShapeSchema.extend({ pause: RunPauseSchema.optional() }).superRefine(refineRunRecord);
export const RunRecordBeforePauseOriginSchema = RunRecordShapeSchema.superRefine(refineRunRecord);
export const PredecessorRunRecordSchema = RunRecordShapeSchema.extend({ envelope: PredecessorRunEnvelopeSchema })
  .superRefine(refineRunRecord);
export type PredecessorRunRecord = z.infer<typeof PredecessorRunRecordSchema>;
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const RunClaimSchema = z.strictObject({
  workerId: WorkerIdSchema,
  claimGeneration: PositiveIntSchema,
  heartbeatAt: IsoInstantSchema,
});
export type RunClaim = z.infer<typeof RunClaimSchema>;

export function runClaim(record: Pick<RunRecord, "lifecycle" | "claimGeneration">): RunClaim | undefined {
  const { lifecycle } = record;
  if (!isClaimedRunState(lifecycle.state)) return undefined;
  if (!("workerId" in lifecycle)) return undefined;
  return Object.freeze(RunClaimSchema.parse({
    workerId: lifecycle.workerId,
    claimGeneration: record.claimGeneration,
    heartbeatAt: lifecycle.heartbeatAt,
  }));
}
