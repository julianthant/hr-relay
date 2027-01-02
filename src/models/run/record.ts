import { ProtectedInputBindingsSchema, valueFreeProtectedInput } from "../write-safety/protected-input.js";
import { z } from "zod";
import { RunCompletionSchema } from "./completion.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { RunDisplayNameSchema } from "./display-name.js";
import { FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema, PositiveIntSchema, WorkerIdSchema, RunSessionIdSchema } from "../../rules/identity/ids.js";
import { AppVersionSchema } from "../dashboard/primitives.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { PredecessorRunEnvelopeSchema, RunEnvelopeSchema } from "./envelope.js";

import { RunLifecycleSchema, RunDelegationRefreshSchema, isClaimedRunState } from "./run-lifecycle.js";
export {
  RunStateSchema,
  type RunState,
  RunLifecycleSchema,
  type RunLifecycle,
  isClaimedRunState,
  isTerminalRunState,
  runTransitionViolation,
  delegationDependencyTransitionViolation,
  RunDelegationRefreshSchema,
} from "./run-lifecycle.js";
export { RunOutcomeSchema } from "./lifecycle-vocabulary.js";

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
type RefinedRunRecord = Omit<z.infer<typeof RunRecordShapeSchema>, "envelope"> & { envelope: z.infer<typeof PredecessorRunEnvelopeSchema> };
export function isLaunchRoot({ parent, startAt, continuation, sourceBound, recovery, retryOf, injected, freshnessOverride }: RefinedRunRecord["envelope"]) {
  return parent === undefined && startAt === undefined && continuation === undefined && sourceBound === undefined
    && recovery === undefined && retryOf === undefined && injected === undefined && freshnessOverride === undefined;
}

function refineLaunchFailure(record: RefinedRunRecord, context: z.RefinementCtx): void {
  if (record.lifecycle.state === "terminal" && record.lifecycle.launchFailure !== undefined
    && (!isLaunchRoot(record.envelope) || record.sessionId === undefined || record.cancelSummary !== undefined
      || record.version <= record.lifecycle.launchFailure.queuedVersion || record.claimGeneration !== 0
      || record.pause !== undefined || record.cancelRequested !== undefined || record.delegationRefresh !== undefined
      || (record.version === 2 && record.updatedAt !== record.lifecycle.endedAt))) {
    context.addIssue({ code: "custom", path: ["lifecycle", "launchFailure"], message: "failed launch must bind an unclaimed attempt" });
  }
}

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
  refineLaunchFailure(record, context);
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
function hasSettledOutcome(lifecycle: RefinedRunRecord["lifecycle"]): boolean {
  return lifecycle.state === "terminal" && ["done", "failed"].includes(lifecycle.outcome);
}

function refineRunCompletion(run: RefinedRunRecord, context: z.RefinementCtx): void {
  refineDelegationRefresh(run, context);
  const completion = run.completion;
  const settled = hasSettledOutcome(run.lifecycle);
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

function refineDelegationRefresh(run: RefinedRunRecord, context: z.RefinementCtx): void {
  if (run.delegationRefresh?.phase === "waiting" && run.lifecycle.state !== "queued"
    && !(run.lifecycle.state === "terminal" && !["done", "failed"].includes(run.lifecycle.outcome))) {
    context.addIssue({ code: "custom", path: ["delegationRefresh"], message: "a waiting delegation refresh cannot execute or complete" });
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
