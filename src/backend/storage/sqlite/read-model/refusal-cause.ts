import { z } from "zod";
import { serializeErrorCauses } from "../../../../models/failures/error-origins.js";
import { NotificationRecordSchema } from "../../../../models/notifications/notifications.js";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { NotificationPublicationSchema } from "../notification-publications.js";

const MAX_CAUSES = 4;
const MAX_PLACES = 4;
const FIELDS = new Set([NotificationRecordSchema, NotificationPublicationSchema, ...NotificationTriggerEventSchema.options]
  .flatMap(schema => Object.keys(schema.shape)));

export const RefusalCauseSchema = z.strictObject({ detail: z.string().min(1).max(4_096), code: z.literal("SCHEMA_INVALID").optional() });
export type RefusalCause = z.infer<typeof RefusalCauseSchema>;

export class ModelRefusalError extends Error {
  readonly detail: string;
  readonly code: RefusalCause["code"];
  constructor(cause: RefusalCause) {
    super("dashboard-read-model-refused");
    this.name = "ModelRefusalError";
    this.detail = cause.detail;
    this.code = cause.code;
  }
}

function schemaPlaces(error: z.ZodError): string {
  const places = new Set(error.issues.map(({ code, path }) =>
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
    if (cause instanceof ModelRefusalError) return cause.detail;
    if (cause.name === "TimeoutError" || cause.name === "AbortError") return cause.name;
  }
  return undefined;
}
