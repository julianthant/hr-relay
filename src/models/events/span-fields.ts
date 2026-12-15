import { ObservedDataDirectionSchema } from "../workflow/operation-action-identity.js";
import { z } from "zod";
import { DataObservationOriginsSchema } from "./data-observation-origin.js";
import { DataClassificationSchema, refineLocalEvidenceTransformPair } from "../../rules/redaction/redaction-policy.js";
import { SpanOutcomeWireSchema } from "../run/lifecycle-vocabulary.js";

export const RunActionKindSchema = z.enum(["opened", "clicked", "typed", "selected", "checked", "set", "cleared", "pressed", "read", "computed", "verified", "branched", "joined", "gated", "delegated", "session", "screenshot"]);
export const WorkerExecutionSpanKindSchema = z.enum(["worker", "browser"]);
export const TransactionSubjectMatchSchema = z.enum(["match", "mismatch", "unscoped", "not-observed"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const TRACE_PATTERN = /^[a-z0-9]{2,4}-(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]-[0-9a-f]{4}$/;
const TASK_ID_PATTERN = /^(?:(?:ucpath|crm|onbase|kuali|servicenow|i9|new-kronos|old-kronos|sharepoint|extraction|normalization|ocr|roster|workbooks)|workflow:[a-z0-9]+(?:-[a-z0-9]+)*)\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELD_PATH_PATTERN = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/;

export const UuidSchema = z.string().regex(UUID_PATTERN, "must be a UUID");
export const SlugSchema = z.string().regex(SLUG_PATTERN, "must be kebab-case");
export const Hex64Schema = z.string().regex(HEX64_PATTERN, "must be SHA-256 hex");
export const IsoInstantSchema = z.iso.datetime({ offset: true });
export const PositiveIntSchema = z.number().int().positive();
export const NonnegativeIntSchema = z.number().int().nonnegative();
const SpanPathSchema = z.string().min(1);
export const SpanTaskIdSchema = z.string().regex(TASK_ID_PATTERN, "must be <registered-store>/<kebab-case-operation>");
export const SpanFieldPathSchema = z.string().regex(FIELD_PATH_PATTERN, "must be a dot-delimited camelCase object path");

export const JsonValueWireSchema: z.ZodType<unknown> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(),
  z.array(JsonValueWireSchema),
  z.record(z.string(), JsonValueWireSchema),
]));

export type SpanOutcomeWire = z.infer<typeof SpanOutcomeWireSchema>;

export const BaseFields = { ts: IsoInstantSchema, workflow: SlugSchema, pid: PositiveIntSchema } as const;

export const RunSpanIdentityFields = {
  runId: UuidSchema,
  attempt: PositiveIntSchema,
  traceId: z.string().regex(TRACE_PATTERN, "trace id must be <code>-<HHMMSS>-<runId4>"),
  spanPath: SpanPathSchema,
  parentSpanPath: SpanPathSchema.optional(),
} as const;

export const RunSpanFields = { ...BaseFields, ...RunSpanIdentityFields } as const;

export const WorkerSpanIdentityFields = {
  workerId: SlugSchema,
  spanPath: SpanPathSchema,
  parentSpanPath: SpanPathSchema.optional(),
} as const;

export const WorkerSpanFields = { ...BaseFields, ...WorkerSpanIdentityFields } as const;
export const SpanDataClassificationSchema = DataClassificationSchema;
const TransformedSpanFields = {
  key: z.string(),
  state: z.literal("transformed"),
  classification: SpanDataClassificationSchema,
} as const;
const RedactedSpanValueSchema = z.discriminatedUnion("transform", [
  z.strictObject({
    key: z.string(),
    state: z.literal("redacted"),
    classification: SpanDataClassificationSchema,
    transform: z.literal("drop"),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("last4"),
    value: z.string().max(4, "must contain at most four characters"),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("digest"),
    value: Hex64Schema,
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("basename"),
    value: z.string(),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("count"),
    value: z.number().int().nonnegative(),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    key: z.string(),
    state: z.literal("allowed"),
    classification: SpanDataClassificationSchema,
    transform: z.literal("allow"),
    value: JsonValueWireSchema,
    rawValue: JsonValueWireSchema.optional(),
  }),
]).superRefine(refineLocalEvidenceTransformPair);

export const ObservedDataPointWireSchema = z.strictObject({
  direction: ObservedDataDirectionSchema,
  field: SpanFieldPathSchema,
  values: z.array(RedactedSpanValueSchema).min(1),
  origins: DataObservationOriginsSchema.optional(),
});
export type ObservedDataPointWire = z.infer<typeof ObservedDataPointWireSchema>;
