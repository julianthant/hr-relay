import { z } from "zod";
import { SchemaBoundCanonicalValueSchema } from "../../../models/validation/schema-bound-value.js";
import { ActorIdSchema, BrowserSessionIdSchema, CommandIdSchema, FingerprintSchema, IsoInstantSchema, ItemIdSchema, NodeIdSchema, NonNegativeIntSchema, PositiveIntSchema, RunIdSchema, TaskIdSchema, TraceIdSchema, WorkerIdSchema, WorkflowIdSchema, WriteAttemptIdSchema, WriteIntentIdSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { WorkerBrowserCommandKindSchema } from "../../../models/run/worker-control.js";

// Pool CAS uses row versions; zero means unplanned, never a lease version or patch cursor.
const WorkerPoolVersionTargetSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  expectedVersion: NonNegativeIntSchema,
});

// A member command cites the pool member's lifetime in this boot (null before its first spawn) and its in-memory version.
const WorkerMemberTargetSchema = z.strictObject({
  workerId: WorkerIdSchema,
  lifetimeId: z.uuid().nullable(),
  expectedVersion: NonNegativeIntSchema,
});
const WorkerMemberControlTargetSchema = WorkerMemberTargetSchema.extend({ workflowId: WorkflowIdSchema });

export const ParkedWriteCheckTargetSchema = WorkerMemberTargetSchema.extend({
  lifetimeId: z.uuid(),
  installationId: z.uuid(), profileId: z.uuid(), workflowId: WorkflowIdSchema, itemId: ItemIdSchema,
  runId: RunIdSchema, runVersion: PositiveIntSchema, runAttempt: PositiveIntSchema, traceId: TraceIdSchema, nodeId: NodeIdSchema,
  writeIntentId: WriteIntentIdSchema, intentVersion: PositiveIntSchema, intentGeneration: PositiveIntSchema,
  writeAttemptId: WriteAttemptIdSchema, bindingProofDigest: FingerprintSchema, occurrenceKeyDigest: FingerprintSchema,
});
export const ParkedWriteCheckResultSchema = z.strictObject({
  commandId: CommandIdSchema, requestedBy: ActorIdSchema, target: ParkedWriteCheckTargetSchema,
  observedAt: IsoInstantSchema, held: z.literal(true), provenance: z.enum(["system-probe", "not-observed"]),
  state: z.enum(["absent", "ambiguous", "unknown", "unavailable"]),
  code: z.enum(["PARKED_CHECK_ABSENT", "PARKED_CHECK_AMBIGUOUS", "PARKED_CHECK_UNKNOWN", "PARKED_CHECK_UNAVAILABLE", "PARKED_CHECK_OCCURRENCE_UNPROVED"]),
  probeTaskId: TaskIdSchema.optional(), evidenceDigest: FingerprintSchema,
}).superRefine((result, context) => {
  const state = result.code === "PARKED_CHECK_ABSENT" ? "absent"
    : result.code === "PARKED_CHECK_UNAVAILABLE" ? "unavailable" : result.code === "PARKED_CHECK_UNKNOWN" ? "unknown" : "ambiguous";
  if (result.state !== state || (result.provenance === "system-probe") !== (result.probeTaskId !== undefined)
    || ((result.state === "absent" || result.state === "ambiguous") && result.provenance !== "system-probe")) {
    context.addIssue({ code: "custom", message: "a held check must state the actual registered observation and provenance" });
  }
});
export type ParkedWriteCheckTarget = z.infer<typeof ParkedWriteCheckTargetSchema>;
export type ParkedWriteCheckResult = z.infer<typeof ParkedWriteCheckResultSchema>;

/** The worker's observed check, kept on the command audit. */
export const ParkedWriteCheckAcknowledgementSchema = z.strictObject({ result: ParkedWriteCheckResultSchema, evidence: SchemaBoundCanonicalValueSchema.optional(),
  findingsIdentity: z.strictObject({ activityId: z.uuid(), descriptorVersion: PositiveIntSchema, contractFingerprint: FingerprintSchema,
    claimGeneration: PositiveIntSchema, implFingerprint: FingerprintSchema }).optional() }).superRefine((ack, context) => {
  if (ack.findingsIdentity !== undefined && (ack.evidence === undefined || ack.result.probeTaskId !== "ucpath/read-transaction-findings"
    || ack.result.state !== "unknown" || ack.result.provenance !== "system-probe")) {
    context.addIssue({ code: "custom", message: "held findings require their registered unverified read evidence" });
  }
});
export type ParkedWriteCheckAcknowledgement = z.infer<typeof ParkedWriteCheckAcknowledgementSchema>;

export const MAX_WORKERS_PER_WORKFLOW = 16;
const WorkerCountSchema = z.number().int().min(0);
export const PlannedWorkerCountSchema = WorkerCountSchema.max(MAX_WORKERS_PER_WORKFLOW);

export const WorkerRemovalCommandKindSchema = z.enum(["remove-worker", "retry-worker"]);
export const WorkerPauseCommandKindSchema = z.enum(["pause-worker", "resume-worker"]);

export const WorkerBrowserCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: z.literal("check-parked-write"), target: ParkedWriteCheckTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: WorkerRemovalCommandKindSchema, target: WorkerMemberControlTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: z.literal("stop-worker"), target: WorkerMemberControlTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: z.literal("plan-worker-count"), target: WorkerPoolVersionTargetSchema, payload: z.strictObject({ desiredWorkers: WorkerCountSchema }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: z.literal("spawn-worker"), target: WorkerPoolVersionTargetSchema, payload: z.strictObject({ workerId: WorkerIdSchema }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: WorkerPauseCommandKindSchema, target: WorkerMemberControlTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("worker-browser"), type: WorkerBrowserCommandKindSchema, target: WorkerMemberTargetSchema.extend({ lifetimeId: z.uuid(), browserSessionId: BrowserSessionIdSchema }) }),
]);
