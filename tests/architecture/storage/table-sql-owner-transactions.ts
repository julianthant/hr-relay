const SQLITE = "src/backend/storage/sqlite/";

export type TransactionExceptions = Readonly<Record<string, Readonly<Record<string, string>>>>;

export const TRANSACTION_EXCEPTIONS: TransactionExceptions = {
  [`${SQLITE}authority-database/evidence-schema-conversion.ts`]: { "commitEvidenceSchemaConversion: BEGIN EXCLUSIVE": "Appends the sealed conversion after rechecking the stopped source." },
  [`${SQLITE}authority-database/flat-queued-run-cancellation.ts`]: { "cancelInTransaction: BEGIN IMMEDIATE": "Cancels the captured queued runs and writes their terminal evidence atomically under stopped custody." },
  [`${SQLITE}authority-database/native-closure.ts`]: { "ownerImageScript/pinSourceCookie: BEGIN": "Pins the source schema cookie and the online backup of the owner image to one read snapshot in the detached child." },
  [`${SQLITE}authority-database/native-open.ts`]: { "prepareOpenedDatabase: BEGIN": "Validates the opened authority in one committed snapshot." },
  [`${SQLITE}authority-database/native-schema.ts`]: { "runMigrations: BEGIN EXCLUSIVE": "Publishes schema and upgrade evidence atomically under exclusive custody." },
  [`${SQLITE}authority-database/startup-checkpoints.ts`]: { "captureClosingCheckpoint: BEGIN": "Captures closing startup authority and its change position in one read snapshot." },
  [`${SQLITE}authority-database/read-snapshots.ts`]: { "withOutermostReadSnapshot: BEGIN": "Pins the admitted authority read and its projection records." },
  [`${SQLITE}authority-database/registered-person-startup.ts`]: { "repairMissingRunSearchProjection: BEGIN IMMEDIATE": "Repairs only the missing search projection under stopped custody." },
  [`${SQLITE}authority-database/transaction-scope.ts`]: {
    "beginWrite: BEGIN IMMEDIATE": "Admits one outer authority or projection writer before effects.",
    "withSavepoint: SAVEPOINT": "Isolates a nested mutation and its rollback and publication state.",
  },
  [`${SQLITE}authority-dashboard-snapshot.ts`]: { "ownSnapshot: BEGIN": "Pins the dashboard fallback read to one authority version." },
  [`${SQLITE}authority-stopped-reads.ts`]: {
    "inspectExistingDatabaseReadOnly: BEGIN": "Attests the isolated stopped database in one read snapshot.",
    "inspectAuthorityReadIdentityReadOnly: BEGIN": "Reads the stopped authority identity and metadata consistently.",
    "inspectSpanRunAuthorityReadOnly: BEGIN": "Authenticates span roots against one stopped authority snapshot.",
  },
  [`${SQLITE}authority-upgrades.ts`]: { "migrateStoppedAuthority: BEGIN EXCLUSIVE": "Applies stopped schema changes under exclusive custody." },
  [`${SQLITE}backup-inspection.ts`]: {
    "withUpgradedBackupCopy: BEGIN EXCLUSIVE": "Upgrades an isolated scratch backup for compatibility inspection.",
  },
  [`${SQLITE}isolated-history-store.ts`]: {
    "materializeHistoryArchive: BEGIN": "Publishes historical rows and archive metadata together.",
    "writeCopyHistorySeed: BEGIN IMMEDIATE": "Replaces the copy seed and its indexed membership atomically.",
    "upgradeHistoryArchive: BEGIN IMMEDIATE": "Upgrades retained rows and the archive schema together.",
  },
  [`${SQLITE}log-database-maintenance.ts`]: {
    "adoptPredecessorLogs: BEGIN IMMEDIATE": "Proves and copies predecessor log rows into each sidecar atomically.",
  },
  [`${SQLITE}log-database-reconcile.ts`]: {
    "replayRunEvidence: BEGIN": "Pins retained state evidence during replay.",
    "replayRunEvidence: BEGIN IMMEDIATE": "Commits the replayed run evidence together.",
    "reconcileHistory: BEGIN": "Pins the admitted history archive while rebuilding the timeline.",
    "reconcileHistory: BEGIN IMMEDIATE": "Places native rows and the archive cursor in one log commit.",
    "purgeDeletedRuns: BEGIN": "Pins the authority tombstones before each sidecar purge.",
    "purgeDeletedRuns: BEGIN IMMEDIATE": "Purges a group of deleted runs from one sidecar atomically.",
  },
  [`${SQLITE}profile-local-databases.ts`]: {
    "liveBindingScript/readBinding: BEGIN": "Pins profile identity reads in the detached read-only observer.",
    "withReadSnapshot: BEGIN": "Pins a sidecar reader's cursor and log rows to one snapshot.",
    "openSidecar: BEGIN IMMEDIATE": "Creates the log schema and owner record together.",
    "apply: BEGIN": "Reads the committed state batch from one authority version.",
    "writeBatch: BEGIN IMMEDIATE": "Commits each log batch and cursor atomically. For run-scoped pruning, also reserves the state writer from the terminal owner recheck through sidecar commit.",
  },
  [`${SQLITE}readonly-authority-snapshot.ts`]: {
    "withReadonlyAuthoritySnapshot: BEGIN": "Pins the isolated copy's rows and metadata while the reader runs.",
    "createRestoreFenceIndex: BEGIN": "Builds the private restore evidence index in one transaction.",
  },
};
