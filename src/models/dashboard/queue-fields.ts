import { PreflightRefusalCodeSchema } from "../preflight/preflight-contract.js";
import { z } from "zod";
import { WorkerSetupRefusalCodeSchema } from "../run/worker-control.js";
import { RunSessionOriginSchema } from "../run/session.js";
import {
  BrowserSystemIdSchema, IsoInstantSchema, LocalDateSchema, PositiveIntSchema, RunIdSchema,
  WorkflowIdSchema, RunSessionIdSchema,
} from "../../rules/identity/ids.js";
import { PanelKindSchema, RunStepStateSchema } from "./primitives.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { RunOutcomeToneSchema } from "../workflow/presentation-vocabulary.js";

export const ResolvedInstanceSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  instance: RuntimeInstanceSchema,
});

export const QueueStatusSchema = z.enum([
  "queued", "running", "cancelling", "blocked", "awaiting-approval", "done", "failed", "interrupted", "cancelled", "partial",
]);

export const PipelineStepWireSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().min(1),
  state: RunStepStateSchema,
  durationSec: z.number().int().nonnegative().optional(),
  executions: z.number().int().min(2).optional(),
});

export const RunFactWireSchema = z.strictObject({
  label: z.string().min(1),
  value: z.string().min(1),
  groupable: z.literal(true).optional(),
});

export const LinkedRunWireSchema = z.strictObject({
  runId: RunIdSchema,
  partitionDay: LocalDateSchema,
  workflowId: WorkflowIdSchema,
  label: z.string().min(1),
  panelKind: PanelKindSchema,
  status: QueueStatusSchema,
});

export const QueueSessionWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), sessionId: RunSessionIdSchema,
    itemScope: z.enum(["workflow", "session"]),
    presentation: z.strictObject({ layout: z.enum(["items", "batch"]), groupInQueue: z.boolean(), version: PositiveIntSchema, startedAt: IsoInstantSchema }).optional(),
    origin: RunSessionOriginSchema.optional(),
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

export const RunWarningsWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    count: PositiveIntSchema,
    first: z.string().min(1),
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

export const QueueBusinessOutcomeSchema = z.strictObject({
  label: z.string().min(1),
  tone: RunOutcomeToneSchema,
});
export type QueueBusinessOutcome = z.infer<typeof QueueBusinessOutcomeSchema>;

export const StepInterruptWireSchema = z.strictObject({
  action: z.enum(["pause", "stop"]),
  step: z.enum(["cancel", "finish-write"]),
});
export type StepInterruptWire = z.infer<typeof StepInterruptWireSchema>;

export const QUEUE_NOT_STARTING_NO_WORKER = Object.freeze({
  code: "NO_WORKER",
  summary: "No worker is running for this workflow.",
} as const);
export const QueueNotStartingWireSchema = z.union([
  z.strictObject({
    code: z.literal(QUEUE_NOT_STARTING_NO_WORKER.code),
    summary: z.literal(QUEUE_NOT_STARTING_NO_WORKER.summary),
  }),
  z.strictObject({
    code: z.union([PreflightRefusalCodeSchema, WorkerSetupRefusalCodeSchema]),
    summary: z.string().min(1).max(4096),
  }),
]);

export const UNAVAILABLE_WORKFLOW_LABEL = "Unavailable workflow";
export const UNAVAILABLE_WORKFLOW_ID = WorkflowIdSchema.parse("unavailable-workflow");

export const TERMINAL_QUEUE_STATUSES: ReadonlySet<z.infer<typeof QueueStatusSchema>> =
  new Set(["done", "failed", "interrupted", "cancelled", "partial"]);

export function isTerminalQueueStatus(status: string): boolean {
  return TERMINAL_QUEUE_STATUSES.has(QueueStatusSchema.parse(status));
}

export const WorkerMemberBasisSchema = z.strictObject({ lifetimeId: z.uuid().nullable(), version: z.number().int().nonnegative() });

export const WorkerControlWireSchema = z.strictObject({
  basis: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("present"), value: WorkerMemberBasisSchema }), z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) })]),
});
