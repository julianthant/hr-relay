import { z } from "zod";
import pins from "./exceptions.json" with { type: "json" };

const SQLITE = "src/backend/storage/sqlite/";
export const SQLITE_BOUNDARY_PATHS = Object.freeze([
  "assistant-applied-edits.ts", "assistant-chains.ts", "assistant-attachments.ts", "assistant-authorization.ts",
  "assistant-effort-migration.ts", "assistant-grant-retirement.ts", "assistant-history.ts", "assistant-model-preference.ts",
  "assistant-proposals.ts", "assistant-run-watches.ts", "authority-change-admission.ts", "authority-connection.ts",
  "authority-dashboard-snapshot.ts", "authority-database/activity-reads.ts", "authority-database/change-position.ts", "authority-database/crash-recovery.ts", "authority-database/diagnostic-retention.ts", "authority-database/flat-archive-inventory.ts",
  "authority-database/flat-queued-run-cancellation.ts", "authority-database/flat-queued-run-settlement.ts",
  "authority-database/evidence-schema-conversion.ts", "authority-database/fixed-layout-activation.ts", "authority-database/history-lanes.ts", "authority-database/assistant-repository-binding.ts",
  "authority-database/native-closure.ts", "authority-database/native-open.ts", "authority-database/native-rows.ts", "authority-database/native-schema.ts",
  "authority-database/startup-checkpoints.ts", "authority-database/startup-search-rebuild.ts",
  "authority-database/native-repository-binding.ts", "authority-database/repository-binding.ts", "authority-database/profile-custody.ts", "authority-database/queue-day-reads.ts", "authority-database/registered-person-startup.ts",
  "authority-database/read-observation.ts", "authority-database/read-only-inspections.ts", "authority-database/read-snapshots.ts", "authority-database/run-deletion-files.ts", "authority-database/stopped-profile-open.ts", "authority-database/stopped-upgrades.ts", "authority-database/stored-terminal-dependencies.ts", "authority-database/terminal-evidence-checks.ts", "authority-database/terminal-result-rows.ts", "authority-database/transaction-scope.ts", "authority-database/stopped-inventories.ts", "authority-doctor-reads.ts", "authority-inspection.ts", "authority-startup-image-proof.ts", "authority-repositories/native-operations.ts",
  "authority-run-evidence.ts", "authority-stopped-reads.ts", "authority-stored-rows.ts", "authority-upgrades.ts", "backup-inspection.ts",
  "command-record-row.ts", "dashboard-read-lane-worker.ts", "exclusive-session-leases.ts", "failure-note-removal-migration.ts",
  "failure-resolution.ts", "generated-artifacts.ts", "history-archive-admission.ts", "imported-artifacts.ts", "isolated-history-identities.ts",
  "isolated-history-store.ts", "log-database-maintenance.ts", "log-database-reconcile.ts", "native-run-deletion.ts",
  "notification-publications.ts", "pre-build-run-deletion.ts", "worker-custody-migration.ts", "ocr-review.ts",
  "profile-local-databases.ts", "readonly-authority-snapshot.ts", "run-checkpoint-reads.ts", "run-record-row.ts", "run-search-index.ts",
  "run-settlement-row.ts", "run-state-facts.ts", "run-summaries.ts", "settings-activation.ts", "settings-storage.ts", "terminal-reopen-authority.ts",
  "timeline-repository.ts", "transaction-selection.ts", "workbook-library-repository.ts", "workbook-library-upgrade.ts",
  "workbook-migrations.ts", "workbook-storage-shared.ts", "worker-slots.ts",
].map(file => SQLITE + file));
export const EXTRA_SQL = z.record(z.string(), z.strictObject({
  reason: z.string().min(1),
  tables: z.record(z.string(), z.number().int().positive()).optional(),
  dynamic: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
})).parse(pins);
