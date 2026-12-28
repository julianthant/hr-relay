import { z } from "zod";
import { ErrorCatalogCodeSchema } from "../failures/error-catalog.js";
import { ObservationIdSchema, ProviderCapabilityIdSchema, ScenarioIdSchema, TaskIdSchema } from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secret-names.js";
import { UnscopedCommitReasonIdSchema } from "../write-safety/unscoped-commit.js";
import { WriteSafetyRuntimeSchema } from "./write-safety.js";
import {
  SubjectBindingTimingSchema,
  PersonSubjectIdentitySchema,
  ArtifactSubjectIdentitySchema,
  PersonSubjectMatchSchema,
  ArtifactSubjectMatchSchema,
  TaskEffectSchema,
} from "./contract-vocabulary.js";
import { ContractFieldPathSchema, FreshnessPolicySchema, ProvenancePolicySchema } from "./contract-vocabulary.js";

export const TaskErrorCodeSchema = z.union([
  z.string().regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
    "task error code must be kebab-case",
  ),
  ErrorCatalogCodeSchema,
]);

export const SubjectBindingSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("none"),
    reason: z.string().min(1).optional(),
    reviewedReasonId: UnscopedCommitReasonIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("person"),
    expected: z.strictObject({
      fromInput: ContractFieldPathSchema,
      identity: PersonSubjectIdentitySchema,
    }),
    observe: ObservationIdSchema,
    match: PersonSubjectMatchSchema,
    requiredAt: SubjectBindingTimingSchema,
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    expected: z.strictObject({
      fromInput: ContractFieldPathSchema,
      identity: ArtifactSubjectIdentitySchema,
    }),
    observe: ObservationIdSchema,
    match: ArtifactSubjectMatchSchema,
    requiredAt: SubjectBindingTimingSchema,
  }),
]);
export const TaskContractResolutionCorpusSchema = z.strictObject({
  scenarioIds: z.array(ScenarioIdSchema),
  tasks: z.array(z.strictObject({
    id: TaskIdSchema,
    effect: TaskEffectSchema,
  })),
});

const RuntimeZodSchema = z.custom<z.ZodType>(
  (value) => value instanceof z.ZodType,
  "expected a Zod schema",
);
const RuntimeDeferredExampleSchema = z.custom<unknown>(() => true);
const RuntimeTaskContractCommonShape = {
  id: TaskIdSchema,
  title: z.string().min(1),
  input: RuntimeZodSchema,
  output: RuntimeZodSchema,
  errorCodes: z.array(TaskErrorCodeSchema).min(1),
  requires: z.array(SecretNameSchema).optional(),
  providers: z.array(ProviderCapabilityIdSchema).optional(),
  subject: SubjectBindingSpecSchema,
  scenarios: z.array(ScenarioIdSchema),
  example: RuntimeDeferredExampleSchema,
};
const CommitLaunchSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("live") }),
  z.strictObject({ state: z.literal("preview-only"), reason: z.string().trim().min(1), stopPoint: z.string().trim().min(1) }),
]);
export type CommitLaunch = z.infer<typeof CommitLaunchSchema>;

export const RuntimeTaskContractDefinitionSchema = z.discriminatedUnion("effect", [
  z.strictObject({
    ...RuntimeTaskContractCommonShape,
    effect: z.literal("read"),
    freshness: FreshnessPolicySchema,
    provenance: ProvenancePolicySchema,
    artifacts: z.literal("content-addressed").optional(),
  }),
  z.strictObject({
    ...RuntimeTaskContractCommonShape,
    effect: z.literal("prepare"),
    checkpoint: z.literal("in-memory-only"),
  }),
  z.strictObject({
    ...RuntimeTaskContractCommonShape,
    effect: z.literal("commit"),
    launch: CommitLaunchSchema.optional(),
    writeSafety: WriteSafetyRuntimeSchema,
  }),
]);
