import { z } from "zod";
import { ContractSchemaLeafKindSchema } from "../validation/contract-boundary.js";
import { ContractFieldPathSchema, TaskErrorCodeSchema, TaskEffectSchema } from "../task/task-contract.js";
import {
  BrowserSystemIdSchema, FingerprintSchema, ProviderCapabilityIdSchema, ScenarioIdSchema, TaskIdSchema,
} from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secret-names.js";
import { SessionNeedSchema } from "../sessions/session.js";
import { StepProjectionSchema } from "../workflow/presentation.js";
import { WriteCompletionKindSchema } from "../write-safety/write-resolution.js";
import { FreshnessOverridePolicySchema, FactProvenanceSourceSchema, ContractFieldSideSchema } from "../task/contract-vocabulary.js";
import {
  ExplorerSubjectWireSchema, ExplorerFreshnessLimitWireSchema, ExplorerFreshnessWireSchema,
  ExplorerProvenanceWireSchema,
} from "./explorer-task-policy.js";

export const SourcePathSchema = z
  .string()
  .regex(
    /^(?!.*\/\.\.\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/,
    "source path must be a repo-relative slash path with no parent segment",
  )
  .brand<"SourcePath">();

export const SourceLinkWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("resolved"), path: SourcePathSchema }),
  z.strictObject({
    state: z.literal("unresolved"),
    attemptedPath: SourcePathSchema,
    reason: z.string().min(1),
  }),
]);

export const ExplorerUiLinkWireSchema = z.strictObject({
  catalogId: z.string().min(1),
  kind: z.enum(["screen", "element", "page-state", "observation"]),
  system: BrowserSystemIdSchema,
  label: z.string().min(1),
  verifiedAt: z.string().min(1),

  driverSource: z.string().min(1),
});

export const ExplorerTaskBindingWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("bound"),
    storeNamespace: z.string().min(1),
    storeKind: z.enum(["browser", "headless"]),

    driverSystem: BrowserSystemIdSchema.optional(),
    sessions: z.array(SessionNeedSchema).optional(),
  }),
  z.strictObject({
    state: z.literal("pending"),
    note: z.string().min(1),
  }),
]);

export const ExplorerWriteSafetyWireSchema = z.strictObject({
  completionKind: WriteCompletionKindSchema,

  verifyTaskId: TaskIdSchema.optional(),
  probeTaskId: TaskIdSchema,
  recoveryAbsence: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("stabilized"),
      minSinceFenceMs: z.number().int().positive(),
      consistentReads: z.union([z.literal(2), z.literal(3)]),
      minBetweenReadsMs: z.number().int().positive(),
    }),
    z.strictObject({ kind: z.literal("operator-only"), reason: z.string().min(1) }),
    z.strictObject({ kind: z.literal("unprovable"), reason: z.string().trim().min(1) }),
  ]),

  unverifiableByPage: z.strictObject({
    policy: z.literal("always-park"),
    reason: z.string().min(1),
  }).optional(),
});

export const ExplorerFieldRecordedWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("observed"),
    source: FactProvenanceSourceSchema.exclude(["operator"]),
    maxAge: ExplorerFreshnessLimitWireSchema,
    override: FreshnessOverridePolicySchema.optional(),
  }),

  z.strictObject({ state: z.literal("bound"), reason: z.string().min(1) }),

  z.strictObject({ state: z.literal("not-recorded"), reason: z.string().min(1) }),

  z.strictObject({ state: z.literal("checkpointed"), reason: z.string().min(1) }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string().min(1) }),
]);

export const ExplorerContractFieldWireSchema = z.strictObject({
  path: ContractFieldPathSchema,
  side: ContractFieldSideSchema,
  kind: ContractSchemaLeafKindSchema,
  presence: z.enum(["always", "sometimes"]),

  options: z.array(z.string()).min(1).optional(),
  recorded: ExplorerFieldRecordedWireSchema,
});

export const ExplorerTaskWireSchema = z.strictObject({
  arm: StepProjectionSchema.shape.kind.extract(["task", "prepare", "commit"]),
  taskId: TaskIdSchema,
  title: z.string().min(1),
  effect: TaskEffectSchema,
  binding: ExplorerTaskBindingWireSchema,
  errorCodes: z.array(TaskErrorCodeSchema).min(1),
  requires: z.array(SecretNameSchema),
  providers: z.array(ProviderCapabilityIdSchema),
  freshness: ExplorerFreshnessWireSchema.optional(),
  provenance: ExplorerProvenanceWireSchema.optional(),
  artifacts: z.literal("content-addressed").optional(),
  checkpoint: z.literal("in-memory-only").optional(),
  subject: ExplorerSubjectWireSchema,
  scenarios: z.array(ScenarioIdSchema),
  ui: z.array(ExplorerUiLinkWireSchema),
  writeSafety: ExplorerWriteSafetyWireSchema.optional(),
  inputSchemaHash: FingerprintSchema,
  outputSchemaHash: FingerprintSchema,

  fields: z.array(ExplorerContractFieldWireSchema),
  contractSource: SourceLinkWireSchema,

  implSource: SourceLinkWireSchema,
  implFingerprint: FingerprintSchema,
});
