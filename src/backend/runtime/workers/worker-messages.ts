import { LogAppendReceiptSchema } from "../../storage/events/log-mutations.js";
import { z } from "zod";
import { WorkerRefusalStandingSchema } from "../../../models/preflight/preflight-contract.js";
import { WorkerBrowserObservationSchema, WorkerSetupRefusalCodeSchema } from "../../../models/run/worker-control.js";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, IsoInstantSchema, RunIdSchema, WorkerIdSchema } from "../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { TimelineAppendSchema } from "../../../models/events/timeline.js";

/** The worker family of the parent/child IPC pipe; lifetime transfer and Nominatim own their own kinds. */
export const WORKER_MESSAGE_PREFIX = "worker-";
export const WORKER_LOG_PREFIX = "worker-log-";
export const WorkerLogEnableSchema = z.strictObject({ kind: z.literal("worker-log-enabled") });

const logSequence = z.number().int().positive();
export const WorkerLogMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("worker-log-append"), seq: logSequence, record: TimelineAppendSchema }),
  z.strictObject({ kind: z.literal("worker-log-flush"), requestId: z.uuid(), throughSeq: z.number().int().nonnegative(), final: z.literal(true).optional() }),
]);
export type WorkerLogMessage = z.infer<typeof WorkerLogMessageSchema>;
export const WorkerLogAckSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("worker-log-ack"), throughSeq: logSequence, rows: z.array(LogAppendReceiptSchema).min(1) }),
  z.strictObject({ kind: z.literal("worker-log-flushed"), requestId: z.uuid(), throughSeq: z.number().int().nonnegative() }),
]);
export type WorkerLogAck = z.infer<typeof WorkerLogAckSchema>;

export const WorkerControlRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.enum(["refresh-browser", "reopen-browser"]), browserSessionId: BrowserSessionIdSchema }),
  z.strictObject({ type: z.literal("check-parked-write"), command: JsonValueSchema }),
  z.strictObject({ type: z.literal("close-for-removal") }),
]);
export type WorkerControlRequest = z.infer<typeof WorkerControlRequestSchema>;

export const WorkerReplyOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("done"), result: JsonValueSchema }),
  z.strictObject({ state: z.literal("refused"), code: ErrorCatalogCodeSchema, message: z.string().min(1) }),
]);
export type WorkerReplyOutcome = z.infer<typeof WorkerReplyOutcomeSchema>;

export const WorkerActivitySchema = z.strictObject({
  state: z.enum(["idle", "busy", "waiting", "paused"]), runId: RunIdSchema.optional(),
  /** What a waiting worker's browser is doing. */
  waiting: z.enum(["acquiring", "authenticating", "closing"]).optional(),
  /** Set while an idle worker waits out a preflight refusal. */
  refusal: WorkerRefusalStandingSchema.optional(),
}).refine(activity => activity.state === "busy" ? activity.runId !== undefined : activity.runId === undefined || activity.state === "waiting", "worker-activity-run-binding-invalid")
  .refine(activity => activity.waiting === undefined || activity.state === "waiting", "worker-activity-waiting-invalid")
  .refine(activity => activity.refusal === undefined || activity.state === "idle", "worker-activity-refusal-invalid");
export type WorkerActivity = z.infer<typeof WorkerActivitySchema>;

export type WorkerChildBrowserObservation = z.infer<typeof WorkerBrowserObservationSchema>;

export const WorkerChildMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("worker-ready"), workerId: WorkerIdSchema, pid: z.number().int().positive(), profileId: z.uuid(),
    sessionGeneration: z.number().int().nonnegative(), browserSystems: z.array(BrowserSystemIdSchema), activity: WorkerActivitySchema }),
  z.strictObject({ kind: z.literal("worker-activity"), activity: WorkerActivitySchema }),
  z.strictObject({ kind: z.literal("worker-browser"), observation: WorkerBrowserObservationSchema }),
  z.strictObject({ kind: z.literal("worker-reply"), requestId: z.uuid(), outcome: WorkerReplyOutcomeSchema }),
  /** The catalog code of the error ending this child, sent before it exits. */
  z.strictObject({ kind: z.literal("worker-failed"), code: ErrorCatalogCodeSchema }),
  z.strictObject({ kind: z.literal("worker-setup-refused"), code: WorkerSetupRefusalCodeSchema }),
]);
export type WorkerChildMessage = z.infer<typeof WorkerChildMessageSchema>;

export const WorkerDirectiveSchema = z.enum(["run", "pause"]);
export type WorkerDirective = z.infer<typeof WorkerDirectiveSchema>;

const requestIdentity = { requestId: z.uuid(), sequence: z.number().int().positive() };
export const WorkerParentMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("worker-stop"), reason: z.enum(["operator", "shutdown", "logout", "reset", "remove", "fault", "idle"]), mode: z.literal("after-run") }),
  z.strictObject({ kind: z.literal("worker-work-available") }),
  z.strictObject({ kind: z.literal("worker-pause"), ...requestIdentity }),
  z.strictObject({ kind: z.literal("worker-resume"), ...requestIdentity }),
  z.strictObject({ kind: z.literal("worker-request"), ...requestIdentity, sentAt: IsoInstantSchema, deadlineMs: z.number().int().positive(), request: WorkerControlRequestSchema }),
]);
export type WorkerParentMessage = z.infer<typeof WorkerParentMessageSchema>;
export type WorkerStopReason = Extract<WorkerParentMessage, { kind: "worker-stop" }>["reason"];
