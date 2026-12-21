import { EvidenceSchemaConversionSchema } from "../storage/evidence-schema-admission.js";
import { z } from "zod";
import { EVIDENCE_SCHEMA_UPGRADE_VERSIONS, RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS } from "./authority-schema-versions.js";
import { RunRecordSchema, RunStateSchema } from "../run/record.js";
import { DeletedRunRecordSchema } from "../run/deleted-run.js";
import { LogoutOperationSchema } from "../profiles/profile.js";
import {
  FingerprintSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID,
  NonNegativeIntSchema, PositiveIntSchema, RunIdSchema,
} from "../../rules/identity/ids.js";

export const AuthorityUpgradePhaseSchema = z.enum(["baseline", "settled"]);

const AuthorityUpgradeRecordBaseSchema = z.strictObject({
  recordKey: z.uuid(),
  upgradeId: z.union([z.literal("fresh"), FingerprintSchema]),
  fromSchemaVersion: NonNegativeIntSchema,
  toSchemaVersion: PositiveIntSchema,
  by: z.literal(LOCAL_OPERATOR_ACTOR_ID),
  recordedAt: IsoInstantSchema,
});

const AuthorityUpgradeBaselineRecordSchema = AuthorityUpgradeRecordBaseSchema.extend({
  upgradeId: z.literal("fresh"),
  phase: AuthorityUpgradePhaseSchema.extract(["baseline"]),
  fromSchemaVersion: z.literal(0),
  toSchemaVersion: z.literal(RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS),
});

const AuthorityForwardUpgradeRecordSchema = AuthorityUpgradeRecordBaseSchema.extend({
  upgradeId: FingerprintSchema,
  phase: AuthorityUpgradePhaseSchema.extract(["settled"]),
  planDigest: FingerprintSchema,
  startupLogout: z.strictObject({ operation: LogoutOperationSchema, postimage: FingerprintSchema }).optional(),
  backup: z.strictObject({
    manifestPath: z.string().min(1),
    sha256: FingerprintSchema,
    authorityGeneration: NonNegativeIntSchema,
  }),
});

export const AuthorityEvidenceSchemaUpgradeRecordSchema = AuthorityForwardUpgradeRecordSchema.omit({ startupLogout: true }).extend({
  fromSchemaVersion: z.literal(EVIDENCE_SCHEMA_UPGRADE_VERSIONS), toSchemaVersion: z.literal(EVIDENCE_SCHEMA_UPGRADE_VERSIONS),
  evidenceSchemas: EvidenceSchemaConversionSchema, evidenceSchemaMac: FingerprintSchema,
});

export const AuthorityUpgradeRecordSchema = z.union([
  AuthorityUpgradeBaselineRecordSchema,
  AuthorityForwardUpgradeRecordSchema,
  AuthorityEvidenceSchemaUpgradeRecordSchema,
]);
export type AuthorityUpgradeRecord = z.infer<typeof AuthorityUpgradeRecordSchema>;
export type AuthorityForwardUpgradeRecord = z.infer<typeof AuthorityForwardUpgradeRecordSchema>;
export type AuthorityEvidenceSchemaUpgradeRecord = z.infer<typeof AuthorityEvidenceSchemaUpgradeRecordSchema>;

export const RunExistenceSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), runId: RunIdSchema }),
  z.strictObject({
    state: z.literal("present"),
    disposition: z.literal("live"),
    run: RunRecordSchema,
  }),
  z.strictObject({ state: z.literal("deleted"), tombstone: DeletedRunRecordSchema }),
]);
export type RunExistence = z.infer<typeof RunExistenceSchema>;

export const RunRecordRefusalSchema = z.discriminatedUnion("reason", [
  z.strictObject({ reason: z.literal("conflict"), currentVersion: PositiveIntSchema }),
  z.strictObject({ reason: z.literal("identity-conflict"), field: z.enum(["runId", "attempt", "runNumber", "itemId", "sessionId"]) }),
  z.strictObject({ reason: z.literal("illegal-transition"), from: RunStateSchema, to: RunStateSchema, message: z.string().min(1) }),
  z.strictObject({ reason: z.literal("worker-busy"), runId: RunIdSchema }),
  z.strictObject({ reason: z.literal("none-eligible"), notBefore: IsoInstantSchema.optional(), cancellationSettled: z.literal(true).optional() }),
  z.strictObject({ reason: z.literal("policy-refused"), message: z.string().min(1).optional() }),
  z.strictObject({ reason: z.literal("tree-non-terminal"), runId: RunIdSchema }),
  z.strictObject({ reason: z.literal("schema-mismatch"), digest: FingerprintSchema }),
  z.strictObject({ reason: z.enum([
    "parent-missing", "retry-of-missing", "tombstoned", "runtime-stale", "cursor-stale",
    "owned-by-worker", "lost", "replay-divergent", "invalid-state",
    "source-deleted", "not-terminal", "already-archived", "workflow-unregistered",
    "is-member", "use-archive-door", "retention-not-due", "shared-checkpoint", "unresolved-write",
  ]) }),
]);
export type RunRecordRefusal = z.infer<typeof RunRecordRefusalSchema>;
