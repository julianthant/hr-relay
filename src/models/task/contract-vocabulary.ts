import { z } from "zod";

export const SubjectBindingTimingSchema = z.enum(["before-subject-read", "after-prepare-before-fence"]);
export const FreshnessOverridePolicySchema = z.enum(["forbidden", "audited"]);
export const FactProvenanceSourceSchema = z.enum(["live", "derived", "operator"]);
export const ContractFieldSideSchema = z.enum(["input", "output"]);
export const PersonSubjectIdentitySchema = z.enum(["eid", "name", "eid-and-name"]);
export const ArtifactSubjectIdentitySchema = z.enum(["artifact-id", "sha256", "document-id"]);
export const PersonSubjectMatchSchema = z.enum(["normalized-exact-eid", "normalized-exact-name", "eid-and-name"]);
export const ArtifactSubjectMatchSchema = z.literal("exact");

export const ContractFieldPathSchema = z.string().regex(
  /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/,
  "contract field path must be a dot-delimited object path",
).brand<"ContractFieldPath">();

export const FreshnessLimitSchema = z.union([
  z.number().int().nonnegative().finite(),
  z.literal(Number.POSITIVE_INFINITY),
]);

export const FreshnessPolicySchema = z.strictObject({
  defaultMaxAgeMs: FreshnessLimitSchema,
  defaultOverride: FreshnessOverridePolicySchema.optional(),
  byField: z.array(z.strictObject({
    path: ContractFieldPathSchema,
    maxAgeMs: FreshnessLimitSchema,
    override: FreshnessOverridePolicySchema.optional(),
  })).optional(),
});

export const ProvenancePolicySchema = z.strictObject({
  default: FactProvenanceSourceSchema.exclude(["operator"]),
  byField: z.array(z.strictObject({
    path: ContractFieldPathSchema,
    source: FactProvenanceSourceSchema.exclude(["operator"]),
  })).optional(),
}).superRefine((policy, context) => {
  const seen = new Map<string, "live" | "derived">();
  for (const [index, rule] of (policy.byField ?? []).entries()) {
    const previous = seen.get(rule.path);
    if (previous !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["byField", index, "path"],
        message: previous === rule.source
          ? `duplicate provenance rule for ${rule.path}`
          : `conflicting provenance rules for ${rule.path}: ${previous} and ${rule.source}`,
      });
    } else {
      seen.set(rule.path, rule.source);
    }
  }
});

export const TaskEffectSchema = z.enum(["read", "prepare", "commit"]);
export const OperationWritePhaseSchema = TaskEffectSchema.exclude(["read"]);
