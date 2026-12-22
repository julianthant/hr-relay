import { z } from "zod";
import { NotificationCollectionOperationSchema } from "../../../../models/notifications/notifications.js";
import { RefusalCauseSchema } from "./refusal-cause.js";

const runId = z.string().min(1);
const NotificationKeySchema = z.union([
  z.enum(["notifications", "notification-list"]),
  z.templateLiteral(["notification-target:", z.uuid()]), z.templateLiteral(["notification-publication:", z.uuid()]),
  z.templateLiteral(["notification-collection:", NotificationCollectionOperationSchema]),
]);
export type NotificationKey = z.infer<typeof NotificationKeySchema>;
const ViewKeySchema = z.union([
  z.templateLiteral(["run-detail:", runId]), z.templateLiteral(["run-panel:", runId]),
  z.templateLiteral(["startup:", z.string().regex(/^\d+$/u)]),
  z.templateLiteral(["queue-day:", z.string().min(1)]), NotificationKeySchema, z.literal("lifecycle"),
]);
export type ViewKey = z.infer<typeof ViewKeySchema>;

const QueueInputSchema = z.strictObject({ revision: z.int().nonnegative(), facts: z.string().min(1) });
export type QueueInput = z.infer<typeof QueueInputSchema>;

const ViewBodySchema = z.strictObject({ key: ViewKeySchema, body: z.string(), pinned: z.boolean(),
  bodySeq: z.int().nonnegative().optional(), processRevision: z.int().nonnegative().optional(),
  builtAt: z.number().optional(), validUntil: z.number().optional(), partial: z.boolean().optional() });
export type ViewBody = z.infer<typeof ViewBodySchema>;

const RefusalSchema = z.strictObject({ state: z.literal("refused"), key: ViewKeySchema, code: z.literal("DASHBOARD_READ_MODEL_UNAVAILABLE"),
  cause: RefusalCauseSchema });
export type ViewRefusal = z.infer<typeof RefusalSchema>;

export const ModelFrameSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("rebuilding") }),
  z.strictObject({ state: z.literal("degraded"), cause: RefusalCauseSchema.optional() }),
  z.strictObject({ state: z.literal("live"), seq: z.int().nonnegative(), views: z.array(ViewBodySchema), removed: z.array(ViewKeySchema),
    failed: z.array(RefusalSchema).optional(), acknowledged: z.int().nonnegative() }),
]);
export type ModelFrame = z.infer<typeof ModelFrameSchema>;

const request = z.int().positive();
export const ModelRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("model-touch"), key: ViewKeySchema }),
  z.strictObject({ kind: z.literal("model-tick"), request }),
  z.strictObject({ kind: z.literal("model-open"), key: ViewKeySchema, request, facts: z.string().optional(), reopen: request.optional(), queue: QueueInputSchema.optional() }),
  z.strictObject({ kind: z.literal("model-release"), key: ViewKeySchema, request, openId: request }),
]);
export type ModelRequest = z.infer<typeof ModelRequestSchema>;
