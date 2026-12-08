import { z } from "zod";
import { ObservationIdSchema } from "../../rules/identity/ids.js";
import {
  ArtifactSubjectIdentitySchema, ArtifactSubjectMatchSchema, ContractFieldPathSchema, FactProvenanceSourceSchema,
  FreshnessOverridePolicySchema, PersonSubjectIdentitySchema, PersonSubjectMatchSchema, SubjectBindingTimingSchema,
} from "../task/contract-vocabulary.js";

/** The contract's declared subject binding (ref task-contract), projected without its schemas. */
export const ExplorerSubjectWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("none"),
    reason: z.string().min(1).optional(),
    reviewedReasonId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.enum(["person", "artifact"]),
    fromInput: ContractFieldPathSchema,
    identity: z.enum([...PersonSubjectIdentitySchema.options, ...ArtifactSubjectIdentitySchema.options]),
    observe: ObservationIdSchema,
    match: z.enum([...PersonSubjectMatchSchema.options, ArtifactSubjectMatchSchema.value]),
    requiredAt: SubjectBindingTimingSchema,
  }),
]);

export type ExplorerSubjectWire = z.infer<typeof ExplorerSubjectWireSchema>;

/** A freshness bound, JSON-safe; an unbounded policy crossing this wire is stated as such rather than serialized to `null`. */
export const ExplorerFreshnessLimitWireSchema = z.union([
  z.number().int().nonnegative(),
  z.literal("unbounded"),
]);

export const ExplorerFreshnessWireSchema = z.strictObject({
  defaultMaxAge: ExplorerFreshnessLimitWireSchema,
  defaultOverride: FreshnessOverridePolicySchema.optional(),
  byField: z.array(z.strictObject({
    path: ContractFieldPathSchema,
    maxAge: ExplorerFreshnessLimitWireSchema,
    override: FreshnessOverridePolicySchema.optional(),
  })),
});

export type ExplorerFreshnessWire = z.infer<typeof ExplorerFreshnessWireSchema>;

export const ExplorerProvenanceWireSchema = z.strictObject({
  default: FactProvenanceSourceSchema.exclude(["operator"]),
  byField: z.array(z.strictObject({
    path: ContractFieldPathSchema,
    source: FactProvenanceSourceSchema.exclude(["operator"]),
  })),
});

export type ExplorerProvenanceWire = z.infer<typeof ExplorerProvenanceWireSchema>;
