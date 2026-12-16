import { CommandAuditIdSchema, CommandIdSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema } from "../../rules/identity/ids.js";
import { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";

export const ASSISTANT_PHASE_ONE_TABLES = Object.freeze(["assistant_proposals", "assistant_proposal_rows", "assistant_session_claims"] as const);
export const ASSISTANT_CHAIN_TABLES = Object.freeze(["assistant_chains", "assistant_chain_steps"] as const);

export const AuthorityTableNameSchema = z.enum([
  "assistant_model_preference",
  "database_states",
  "database_upgrades",
  "settings_snapshots",
  "commands",
  "command_audits",
  "settings",
  "assistant_chats",
  "assistant_actions",
  "assistant_conversations",
  "assistant_messages",
  "assistant_attachments",
  "run_batches",
  "deleted_runs",
  "runs",
  "run_requests",
  "run_delegations",
  "delegation_dependencies",
  "run_checkpoints",
  "gate_results",
  "run_results",
  "run_failures",
  "run_receipts",
  "write_intents",
  "write_attempts",
  "worker_pools",
  "worker_slots",
  "auth_leases",
  "exclusive_session_leases",
  "ocr_review_revisions",
  "ocr_source_uploads",
  "ocr_approved_snapshots",
  "notifications",
  "notification_states",
  "artifacts",
  "diagnostic_snapshots",
  "diagnostic_files",
  "dryrun_results",
  "run_search",
  "workflow_workbook_selections",
  "workbook_creations",
  "workbook_types",
  "workbook_operations",
  "workbook_library",
  "workbook_library_state",
  "workbook_library_actions",
  "workbook_payloads", "workbook_run_versions",
  ...ASSISTANT_PHASE_ONE_TABLES,
  "assistant_applied_edits",
  ...ASSISTANT_CHAIN_TABLES,
  "assistant_run_watches",
  "run_state_facts",
  "run_evidence",
]);

export const RETIRED_WORKBOOK_TABLES = ["workbook_library_history", "workbook_library_snapshots"] as const;
export const CHANGE_LOG_TABLE = "authority_changes";
export const RUN_REFERENCES_TABLE = "run_references";
export const CHANGE_TRACKING_TABLES = deepFreeze([CHANGE_LOG_TABLE, RUN_REFERENCES_TABLE] as const);
export const RUN_SEARCH_FTS_TABLES = deepFreeze(["run_search_fts", "run_search_fts_config", "run_search_fts_content",
  "run_search_fts_data", "run_search_fts_docsize", "run_search_fts_idx"] as const);
export const AUTHORITY_DERIVED_TABLES = deepFreeze([...CHANGE_TRACKING_TABLES, ...RUN_SEARCH_FTS_TABLES] as const);

export const ProjectionTableNameSchema = z.enum([]);

export const TableNameSchema = z.union([AuthorityTableNameSchema, ProjectionTableNameSchema]);
const ALL_TABLE_NAMES = [...AuthorityTableNameSchema.options, ...ProjectionTableNameSchema.options];

const AuthorityTableSpecSchema = z.strictObject({
  name: AuthorityTableNameSchema,
  classification: z.literal("authority"),
  schemaVersion: z.literal(1),
  generationAccounting: z.literal("outer-authority-transaction"),
  recovery: z.literal("verified-backup-required"),
});

const ProjectionTableSpecSchema = z.strictObject({
  name: ProjectionTableNameSchema,
  classification: z.literal("projection"),
  schemaVersion: z.literal(1),
  generationAccounting: z.literal("none"),
  recovery: z.literal("rebuild-from-native-jsonl"),
});

export const TableSpecSchema = z.discriminatedUnion("classification", [
  AuthorityTableSpecSchema,
  ProjectionTableSpecSchema,
]);

export const AuthorityTableRegistrySchema = z.array(TableSpecSchema).superRefine((entries, context) => {
  const names = entries.map(({ name }) => name);
  if (new Set(names).size !== names.length) {
    context.addIssue({ code: "custom", message: "authority table registry names must be unique" });
  }
  for (const name of ALL_TABLE_NAMES) {
    if (!names.includes(name)) {
      context.addIssue({ code: "custom", message: `authority table registry omits ${name}` });
    }
  }
});

const authority = (name: z.infer<typeof AuthorityTableNameSchema>) => ({
  name,
  classification: "authority" as const,
  schemaVersion: 1 as const,
  generationAccounting: "outer-authority-transaction" as const,
  recovery: "verified-backup-required" as const,
});

const projection = (name: z.infer<typeof ProjectionTableNameSchema>) => ({
  name,
  classification: "projection" as const,
  schemaVersion: 1 as const,
  generationAccounting: "none" as const,
  recovery: "rebuild-from-native-jsonl" as const,
});

export const AUTHORITY_TABLE_REGISTRY = deepFreeze(AuthorityTableRegistrySchema.parse([
  ...AuthorityTableNameSchema.options.map(authority),
  ...ProjectionTableNameSchema.options.map(projection),
]));

export function auditAuthorityTableRegistry(input: unknown): readonly string[] {
  const parsed = AuthorityTableRegistrySchema.safeParse(input);
  if (!parsed.success) return ["authority table registry failed strict parsing"];
  return [];
}

export type AuthorityTableName = z.infer<typeof AuthorityTableNameSchema>;
export type ProjectionTableName = z.infer<typeof ProjectionTableNameSchema>;
export type TableName = z.infer<typeof TableNameSchema>;
export type TableSpec = z.infer<typeof TableSpecSchema>;

export const ProtectedSettingsEntrySchema = z.strictObject({
  name: z.string().min(1),
  valueId: z.uuid(),
  updatedAt: IsoInstantSchema,
});

export const ProtectedSettingsCurrentRecordSchema = z.strictObject({
  revision: PositiveIntSchema,
  commandId: CommandIdSchema,
  commandFingerprint: FingerprintSchema,
  auditId: CommandAuditIdSchema,
  committedAt: IsoInstantSchema,
  entries: z.array(ProtectedSettingsEntrySchema),
}).superRefine((record, context) => {
  if (record.revision < 2) {
    context.addIssue({
      code: "custom",
      path: ["revision"],
      message: "protected settings current authority begins at the first applied revision 2",
    });
  }
  const names = record.entries.map(({ name }) => name);
  if (new Set(names).size !== names.length) {
    context.addIssue({
      code: "custom",
      path: ["entries"],
      message: "protected settings current entry names must be unique",
    });
  }
});
export type ProtectedSettingsCurrentRecord = z.infer<typeof ProtectedSettingsCurrentRecordSchema>;

export {
  AuthorityUpgradePhaseSchema, AuthorityEvidenceSchemaUpgradeRecordSchema, AuthorityUpgradeRecordSchema,
  type AuthorityUpgradeRecord, type AuthorityForwardUpgradeRecord,
  type AuthorityEvidenceSchemaUpgradeRecord, RunExistenceSchema,
  type RunExistence, RunRecordRefusalSchema, type RunRecordRefusal,
} from "./authority-records.js";
