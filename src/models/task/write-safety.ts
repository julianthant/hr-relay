import { z } from "zod";
import { NegativeSettlementPolicySchema, probeVerdictSchema } from "../../rules/write-safety/write-safety-primitives.js";
import type { JsonValue } from "../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { CompetingWriteSchema, OneOpenWriteSchema, RuntimeFunctionSchema, type EarlierWriteEvidence } from "./competing-write.js";
import { ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../failures/error-catalog.js";
import { BrowserSystemIdSchema, TaskIdSchema, type NodeId } from "../../rules/identity/ids.js";

type IsAny<Value> = 0 extends (1 & Value) ? true : false;
export type CanonicalJsonSchema<Schema extends z.ZodType> =
  IsAny<z.output<Schema>> extends true
    ? never
    : unknown extends z.output<Schema>
      ? never
      : z.output<Schema> extends JsonValue ? Schema : never;

export type ProbeVerdict<Proof extends z.ZodType> = z.output<ReturnType<typeof probeVerdictSchema<Proof>>>;

export const ReadTaskReferenceSchema = z.strictObject({
  taskId: TaskIdSchema,
  effect: z.literal("read"),
});
export type ReadTaskReference = z.infer<typeof ReadTaskReferenceSchema>;

export interface ProofCheck<Output extends z.ZodType, Proof extends z.ZodType> {
  readonly proofSchema: CanonicalJsonSchema<Proof>;
  readonly effectIdentity?: (proof: z.output<Proof>) => JsonValue;
  readonly proofFromOutput: (output: z.output<Output>) => z.input<Proof>;
  readonly proofFromPresentProbe: (
    verdict: Extract<ProbeVerdict<Proof>, { readonly state: "present" }>,
  ) => z.input<Proof>;
  readonly outputFromProof: (proof: z.output<Proof>) => z.input<Output>;
}

export interface ReceiptCheck<Output extends z.ZodType, Proof extends z.ZodType>
  extends ProofCheck<Output, Proof> {
  readonly kind: "receipt";
}

export interface SaveVerifyCheck<Output extends z.ZodType, Proof extends z.ZodType>
  extends ProofCheck<Output, Proof> {
  readonly kind: "save-verify";
  readonly verify: ReadTaskReference;
}

export interface UploadVerifyCheck<Output extends z.ZodType, Proof extends z.ZodType>
  extends ProofCheck<Output, Proof> {
  readonly kind: "upload-verify";
  readonly verify: ReadTaskReference;
  readonly unverifiableByPage?: Readonly<{
    policy: "always-park";
    reason: string;
    operatorAttestationExample: z.input<Proof>;
    attest: (input: unknown, reason: string, checkedAt: string) => z.input<Proof>;
    identify: (proof: z.output<Proof>) => SavedRecordIdentity;
  }>;
}

export type CompletionCheck<Output extends z.ZodType, Proof extends z.ZodType> =
  | ReceiptCheck<Output, Proof>
  | SaveVerifyCheck<Output, Proof>
  | UploadVerifyCheck<Output, Proof>;

export interface Idempotency<Input extends z.ZodType> {
  readonly probe: ReadTaskReference;
  readonly key: (input: z.output<Input>) => string;
  readonly repeat?: "forbidden";
  readonly oneOpenWrite?: Readonly<{ sourceNode: NodeId; blocks: (input: z.output<Input>, earlier: EarlierWriteEvidence) => boolean }>;
  readonly retiredKeys?: Array<Readonly<{
    key: (input: z.output<Input>) => string;
    reason: string;
  }>>;
  readonly recoveryAbsence: z.input<typeof NegativeSettlementPolicySchema>;
}

export const SavedRecordIdentitySchema = z.tuple([BrowserSystemIdSchema, z.string().min(1), z.string().min(1), z.string().min(1)]).readonly();
export type SavedRecordIdentity = z.infer<typeof SavedRecordIdentitySchema>;

type SavedObservationSource = Readonly<{
  schema: z.ZodType;
  identify: (value: unknown) => readonly SavedRecordIdentity[];
}>;

export function savedObservationSource<Schema extends z.ZodType>(schema: Schema, identify: (value: z.output<Schema>) => readonly SavedRecordIdentity[]): SavedObservationSource {
  return { schema, identify: value => identify(schema.parse(value)) };
}

export interface WriteSafety<
  Input extends z.ZodType,
  Output extends z.ZodType,
  Proof extends z.ZodType,
> {
  readonly completion: CompletionCheck<Output, Proof>;
  readonly matchesRetainedProof?: (input: z.output<Input>, proof: z.output<Proof>) => boolean;
  readonly attemptAttribution?: (evidence: Readonly<{
    input: z.output<Input>;
    proof: z.output<Proof>;
    attempt: Readonly<{ writeAttemptId: string; generation: number; fencedAt: string; bindingProofDigest: string }>;
  }>) => boolean;
  readonly savedRecovery?: Readonly<{
    membership: "complete-and-stable";
    identify: (proof: z.output<Proof>) => SavedRecordIdentity;
    observations?: readonly SavedObservationSource[];
    competingWrite?: Readonly<{
      sourceNode: NodeId;
      businessKeyPrefix: (proof: z.output<Proof>) => string;
      matches: (input: z.output<Input>, proof: z.output<Proof>) => boolean;
      missingSource: string;
      conflict: string;
    }>;
  }>;
  readonly currentPresence?: Readonly<{
    scope: "every-reuse" | "prior-run";
    failureCode: ErrorCatalogCode;
    mismatchCode?: ErrorCatalogCode;
    matches: (retained: z.output<Proof>, observed: z.output<Proof>) => boolean;
  }>;
  readonly idempotency: Idempotency<Input>;
}

const RuntimeZodTypeSchema = z.custom<z.ZodType>(
  (value) => value instanceof z.ZodType,
  "expected a Zod schema",
);
const RuntimeExampleSchema = z.custom<unknown>(() => true);
const RuntimeProofCheckShape = {
  proofSchema: RuntimeZodTypeSchema,
  effectIdentity: RuntimeFunctionSchema.optional(),
  proofFromOutput: RuntimeFunctionSchema,
  proofFromPresentProbe: RuntimeFunctionSchema,
  outputFromProof: RuntimeFunctionSchema,
};

export const CompletionCheckRuntimeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), ...RuntimeProofCheckShape }),
  z.strictObject({
    kind: z.literal("save-verify"),
    verify: ReadTaskReferenceSchema,
    ...RuntimeProofCheckShape,
  }),
  z.strictObject({
    kind: z.literal("upload-verify"),
    verify: ReadTaskReferenceSchema,
    unverifiableByPage: z.strictObject({
      policy: z.literal("always-park"),
      reason: z.string().min(1),
      operatorAttestationExample: RuntimeExampleSchema,
      attest: RuntimeFunctionSchema,
      identify: RuntimeFunctionSchema,
    }).optional(),
    ...RuntimeProofCheckShape,
  }),
]);

export const WriteSafetyRuntimeSchema = z.strictObject({
  completion: CompletionCheckRuntimeSchema,
  matchesRetainedProof: RuntimeFunctionSchema.optional(),
  attemptAttribution: RuntimeFunctionSchema.optional(),
  savedRecovery: z.strictObject({
    membership: z.literal("complete-and-stable"),
    identify: RuntimeFunctionSchema,
    observations: z.array(z.strictObject({ schema: RuntimeZodTypeSchema, identify: RuntimeFunctionSchema })).readonly().optional(),
    competingWrite: CompetingWriteSchema.optional(),
  }).optional(),
  currentPresence: z.strictObject({
    scope: z.enum(["every-reuse", "prior-run"]),
    failureCode: ErrorCatalogCodeSchema,
    mismatchCode: ErrorCatalogCodeSchema.optional(),
    matches: RuntimeFunctionSchema,
  }).optional(),
  idempotency: z.strictObject({
    probe: ReadTaskReferenceSchema,
    key: RuntimeFunctionSchema,
    repeat: z.literal("forbidden").optional(),
    oneOpenWrite: OneOpenWriteSchema.optional(),
    retiredKeys: z.array(z.strictObject({
      key: RuntimeFunctionSchema,
      reason: z.string().min(1),
    })).optional(),
    recoveryAbsence: NegativeSettlementPolicySchema,
  }),
}).refine(policy => policy.matchesRetainedProof === undefined || policy.idempotency.repeat === "forbidden",
  "A retained proof comparison requires a one-time transaction");

export const ReviewedUnverifiableByPagePolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  contracts: z.array(z.strictObject({
    taskId: TaskIdSchema,
    reason: z.string().min(1),
  })),
});

export function defineReviewedUnverifiableByPagePolicy(input: unknown) {
  return deepFreeze(ReviewedUnverifiableByPagePolicySchema.parse(input));
}
export const REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY = defineReviewedUnverifiableByPagePolicy({
  schemaVersion: 1,
  contracts: [{ taskId: "servicenow/submit-inquiry", reason: "Staff must check the filed ServiceNow ticket and its PDF." }],
});
