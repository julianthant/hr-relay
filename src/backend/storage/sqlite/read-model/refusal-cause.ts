import { z } from "zod";
import { QueueRecordMembersSchema } from "../../../../models/dashboard/queue-members.js";
import { QueueSurfaceWireSchema } from "../../../../models/dashboard/queue-surface.js";
import { RunResultRecordSchema } from "../../../../models/run/result-record.js";
import { RunEvidenceReceiptSchema } from "../../../../models/trust/evidence.js";
import { serializeErrorCauses } from "../../../../models/failures/error-origins.js";
import { NotificationRecordSchema } from "../../../../models/notifications/notifications.js";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { NotificationPublicationSchema } from "../notification-publications.js";

const MAX_CAUSES = 4;
const MAX_PLACES = 4;
const FIELDS = new Set([NotificationRecordSchema, NotificationPublicationSchema, ...NotificationTriggerEventSchema.options,
  ...QueueSurfaceWireSchema.options, QueueRecordMembersSchema, ...QueueRecordMembersSchema.shape.members.element.options,
  RunResultRecordSchema, RunEvidenceReceiptSchema]
  .flatMap(schema => Object.keys(schema.shape)));

export const RefusalCauseSchema = z.strictObject({ detail: z.string().min(1).max(4_096), code: z.literal("SCHEMA_INVALID").optional() });
export type RefusalCause = z.infer<typeof RefusalCauseSchema>;

export class ModelRefusalError extends Error {
  constructor(readonly refusal: RefusalCause) {
    super("dashboard-read-model-refused");
    this.name = "ModelRefusalError";
  }
}

function schemaPlaces(error: z.ZodError): string {
  const issues = error.issues.flatMap<Pick<z.core.$ZodIssue, "code" | "path">>(issue => issue.code === "invalid_union" && issue.errors.length > 0
    ? issue.errors.flat().map(child => ({ code: child.code, path: [...issue.path, ...child.path] })) : [issue]);
  const places = new Set(issues.map(({ code, path }) =>
    `${code} at ${path.map(segment => typeof segment === "string" && FIELDS.has(segment) ? segment : "*").join(".") || "$"}`));
  return [...places].slice(0, MAX_PLACES).join(", ");
}

function causeLine(error: Error): string {
  const { name, code, stack } = serializeErrorCauses(error)[0];
  const frame = stack.split("\n").slice(1, 2).map(line => line.trim());
  return [name, ...(code === "INTERNAL_FAILURE" ? [] : [code]), ...frame, ...(error instanceof z.ZodError ? [schemaPlaces(error)] : [])].join(" ");
}

function causeChain(error: unknown): readonly Error[] {
  const chain = new Set<Error>();
  for (let cause = error; cause instanceof Error && !chain.has(cause) && chain.size < MAX_CAUSES; cause = cause.cause) chain.add(cause);
  return [...chain];
}

export function refusalCauseOf(error: unknown): RefusalCause {
  const chain = causeChain(error);
  const detail = chain.map(causeLine).join("; caused by ") || "UnknownCause";
  return { detail, ...(chain.some(cause => cause instanceof z.ZodError) ? { code: "SCHEMA_INVALID" as const } : {}) };
}

export function refusalDetailOf(error: unknown): string | undefined {
  for (const cause of causeChain(error)) {
    if (cause instanceof ModelRefusalError) return cause.refusal.detail;
    if (cause.name === "TimeoutError" || cause.name === "AbortError") return cause.name;
  }
  return undefined;
}
