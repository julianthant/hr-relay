import { z } from "zod";
import { SecretSpecSchema, WORKER_PROCESS_MECHANIC_KEYS } from "../config/secrets.js";

const EnvironmentKeySchema = z.union([z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.enum(["SystemRoot", "ProgramFiles", "ProgramFiles(x86)"])]);
export const PROCESS_MECHANICS_ENVIRONMENT_OWNER = "src/models/config/secrets.ts";
const EnvironmentFamilyPrefixSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const SourcePathSchema = z.string().regex(/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*\.(?:[cm]?[jt]sx?)$/);
export const RuntimeEnvironmentExactSpecSchema = z.discriminatedUnion("disposition", [
  z.strictObject({
    key: EnvironmentKeySchema,
    classification: z.enum([...SecretSpecSchema.shape.classification.options, "non-secret-config"]),
    disposition: z.literal("active"),
    channel: z.enum(["config", "config-default", "secret", "config-and-secret", "provider-model", "process-ownership", "development-diagnostics", "process-mechanics", "host-storage", "host-programs"]),
    owner: z.string().regex(/^src\/[a-z0-9/_-]+\.ts$/),
    documented: z.boolean(),
  }),
  z.strictObject({
    key: EnvironmentKeySchema,
    classification: z.enum([...SecretSpecSchema.shape.classification.options, "non-secret-config"]),
    disposition: z.literal("migrated-refused"),
    reason: z.string().min(1),
    documented: z.boolean(),
  }),
  z.strictObject({
    key: EnvironmentKeySchema,
    classification: z.literal("test-only"),
    disposition: z.literal("test-only"),
    owners: z.array(SourcePathSchema).min(1),
    documented: z.boolean(),
  }),
  z.strictObject({
    key: EnvironmentKeySchema,
    classification: z.literal("retired-in-target"),
    disposition: z.literal("retired-in-target"),
    reason: z.string().min(1),
    documented: z.boolean(),
  }),
]);

export const RuntimeEnvironmentFamilySpecSchema = z.strictObject({
  prefix: EnvironmentFamilyPrefixSchema,
  maximum: z.number().int().positive(),
  classification: z.enum(["secret", "test-only"]),
  disposition: z.enum(["active", "test-only"]),
  owners: z.array(SourcePathSchema).min(1),
});

export const ExactEnvironmentReaderOwnerSchema = z.strictObject({
  key: EnvironmentKeySchema,
  paths: z.array(SourcePathSchema).min(1),
});

const ComputedReaderClosedTargetsSchema = z.strictObject({
  kind: z.literal("closed-targets"),
  exact: z.array(EnvironmentKeySchema),
  families: z.array(EnvironmentFamilyPrefixSchema),
}).superRefine((targets, context) => {
  if (targets.exact.length === 0 && targets.families.length === 0) {
    context.addIssue({ code: "custom", message: "computed environment reader needs at least one closed target" });
  }
});

const ComputedReaderBulkTargetSchema = z.strictObject({
  kind: z.literal("bulk-pass-through"),
  boundary: z.enum([
    "dashboard-child-processes",
    "secure-local-environment-admission",
    "test-command-child",
    "xcode-tool-child",
  ]),
  reason: z.string().min(1),
});

const WorkerProcessMechanicsTargetsSchema = z.strictObject({
  kind: z.literal("closed-process-mechanics"),
  exact: z.array(z.enum(WORKER_PROCESS_MECHANIC_KEYS)).length(WORKER_PROCESS_MECHANIC_KEYS.length),
}).superRefine((targets, ctx) => {
  if (new Set(targets.exact).size !== WORKER_PROCESS_MECHANIC_KEYS.length)
    ctx.addIssue({ code: "custom", message: "worker mechanics must name each closed process key exactly once" });
});

interface ReleaseAdmissionCandidate {
  readonly path: string;
  readonly enclosingSymbol: string;
  readonly accessKind: string;
  readonly classification: string;
  readonly targets: { readonly kind: string; readonly boundary?: string };
}

function releaseAdmissionPlacementHolds(reader: ReleaseAdmissionCandidate): boolean {
  const releaseTooling = reader.classification === "release-tooling";
  const admission = reader.targets.kind === "bulk-pass-through" && reader.targets.boundary === "secure-local-environment-admission";
  if (!releaseTooling && !admission) return true;
  return releaseTooling && admission && reader.accessKind === "bulk"
    && reader.path === "scripts/release/tooling-tree.ts" && reader.enclosingSymbol === "assertGitEnvironment";
}

export const ComputedEnvironmentReaderSchema = z.strictObject({
  path: SourcePathSchema,
  enclosingSymbol: z.string().min(1),
  accessKind: z.enum(["unresolved", "bulk"]),
  operation: z.literal("read"),
  occurrenceCount: z.number().int().positive(),
  expressionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  classification: z.enum(["target-accessor", "target-bootstrap", "release-tooling", "test-only"]),
  owner: SourcePathSchema,
  targets: z.union([ComputedReaderClosedTargetsSchema, ComputedReaderBulkTargetSchema, WorkerProcessMechanicsTargetsSchema]),
}).superRefine((reader, context) => {
  if (reader.owner !== reader.path) context.addIssue({ code: "custom", path: ["owner"], message: "computed reader owner must be its exact source path" });
  if (reader.accessKind === "unresolved" && reader.targets.kind !== "closed-targets" && reader.targets.kind !== "closed-process-mechanics") {
    context.addIssue({ code: "custom", path: ["targets"], message: "unresolved reader requires closed exact/family targets" });
  }
  if (reader.accessKind === "bulk" && reader.targets.kind !== "bulk-pass-through" && reader.classification !== "target-accessor") {
    context.addIssue({ code: "custom", path: ["targets"], message: "bulk reader requires an explicit pass-through boundary" });
  }
  if (!releaseAdmissionPlacementHolds(reader)) {
    context.addIssue({ code: "custom", path: ["classification"], message: "release environment admission belongs only to the release Git environment check" });
  }
});

export const RuntimeEnvironmentRegistrySchema = z.strictObject({
  exact: z.array(RuntimeEnvironmentExactSpecSchema).min(1),
  families: z.array(RuntimeEnvironmentFamilySpecSchema),
  exactReaderOwners: z.array(ExactEnvironmentReaderOwnerSchema),
  computedReaders: z.array(ComputedEnvironmentReaderSchema).min(1),
});
