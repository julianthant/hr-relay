const STOPPED = "src/backend/storage/sqlite/authority-database/";

export const STOPPED_AUTHORITY_SQL = {
  [`${STOPPED}assistant-repository-binding.ts`]: { reason: "Reads the admitted profile identity for assistant repositories.", tables: { database_states: 1 } },
  [`${STOPPED}native-open.ts`]: { reason: "Proves the opened authority binding.", tables: { database_states: 2 } },
  [`${STOPPED}native-schema.ts`]: { reason: "Initializes authority metadata and seals the migration journal.", tables: { database_states: 1, database_upgrades: 1 } },
  [`${STOPPED}native-rows.ts`]: {
    reason: "Decodes and writes native records through the statement cache.",
    tables: { commands: 1, runs: 1 },
    dynamic: "a895a312e2c3181ba6f22d3edd5bd1ae50f45e4aeef4741e7576e1b2f43b89b9",
  },
  [`${STOPPED}read-snapshots.ts`]: { reason: "Validates and prunes the retained changes during the admitted snapshot.", tables: { authority_changes: 1 } },
  [`${STOPPED}transaction-scope.ts`]: { reason: "Commits the new authority generation with the validated write.", tables: { database_states: 1 } },
  [`${STOPPED}crash-recovery.ts`]: { reason: "Checks interrupted run and held session state.", tables: { auth_leases: 2, run_checkpoints: 1, write_intents: 1 } },
  [`${STOPPED}stored-terminal-dependencies.ts`]: { reason: "Reads checkpoint rows required to prove terminal dependencies.", tables: { run_checkpoints: 2 } },
  [`${STOPPED}terminal-result-rows.ts`]: { reason: "Records the terminal result and failure in the authority transaction.", tables: { run_failures: 1, run_results: 1 } },
  [`${STOPPED}diagnostic-retention.ts`]: {
    reason: "Sweeps diagnosed artifact files and records their retention state.",
    tables: { diagnostic_files: 1, diagnostic_snapshots: 3 },
  },
  [`${STOPPED}profile-custody.ts`]: {
    reason: "Reads admitted profile custody and its run, worker, and assistant evidence.",
    tables: { auth_leases: 2, commands: 1, exclusive_session_leases: 1, settings_snapshots: 1 },
  },
  [`${STOPPED}run-deletion-files.ts`]: {
    reason: "Proves, resumes, and settles file deletion against committed run deletion records.",
    tables: { command_audits: 1, commands: 1, deleted_runs: 3 },
    dynamic: "fd8781170233672d033cec99fe4a62de637345f9fbb66f787d4db77e7ed42fba",
  },
  [`${STOPPED}activity-reads.ts`]: {
    reason: "Reads admitted activity, failure-pattern inputs, and current run evidence.",
    tables: { auth_leases: 1, command_audits: 1, run_failures: 1, run_receipts: 2, run_results: 2, run_search: 1, run_state_facts: 1, runs: 7, write_intents: 1 },
  },
  [`${STOPPED}queue-day-reads.ts`]: {
    reason: "Reads the committed change window and run inputs for queue day counts and attempts.",
    tables: { authority_changes: 9, commands: 2, deleted_runs: 1, run_references: 2, runs: 8 },
    dynamic: "160b1700fb5a2a5945c42f61425903924f3cf12d3b30c3763dcffcf62334b1a1",
  },
  [`${STOPPED}change-position.ts`]: { reason: "Proves the retained change interval for selected authority tables.", tables: { authority_changes: 3 } },
  [`${STOPPED}evidence-schema-conversion.ts`]: {
    reason: "Publishes a sealed evidence conversion in the stopped upgrade journal.",
    tables: { database_upgrades: 1 },
  },
  [`${STOPPED}evidence-schema-inspection.ts`]: {
    reason: "Inspects the retained run and write evidence for a stopped conversion plan.",
    tables: { gate_results: 1, run_checkpoints: 1, run_delegations: 1, run_results: 1, runs: 1, write_intents: 1 },
  },
  [`${STOPPED}fixed-layout-activation.ts`]: {
    reason: "Compares the verified pre-layout settings with the admitted live settings.",
    tables: { settings_snapshots: 1 },
  },
  [`${STOPPED}read-only-inspections.ts`]: {
    reason: "Reads a diagnosed run's failure causes from the read-only timeline snapshot.",
    tables: { run_failures: 1 },
  },
  [`${STOPPED}recovery-evidence-inspections.ts`]: {
    reason: "Reads timeline, write-attempt, run and deleted-run evidence from read-only and preserved snapshots.",
    tables: { deleted_runs: 1, run_evidence: 3, runs: 1, write_attempts: 2 },
    dynamic: "2d40bd047130893245b7feb672e2124abf5ffef3dd16fe6f204c2d2d9fc04909",
  },
  [`${STOPPED}registered-person-startup.ts`]: {
    reason: "Invalidates the missing search projection before rebuilding it under stopped custody.",
    tables: { database_states: 1 },
  },
  [`${STOPPED}flat-archive-inventory.ts`]: { reason: "Verifies the saved settings and fixed paths in a flat archive.", tables: { settings_snapshots: 1 } },
  [`${STOPPED}flat-queued-run-cancellation.ts`]: { reason: "Invalidates the stopped native6 search projection after cancellation.", tables: { database_states: 1 } },
  [`${STOPPED}flat-queued-run-settlement.ts`]: { reason: "Commits the cancellation and terminal evidence for each captured flat native6 run.", tables: { command_audits: 1, run_results: 1, runs: 1 } },
  [`${STOPPED}stopped-inventories.ts`]: { reason: "Counts a stopped profile's rows and reads its initialization records.", tables: { command_audits: 1, commands: 1, settings_snapshots: 1 }, dynamic: "956da86a6b88733aa0b4a2b88e2cbdf8232df061424fc49208a4d67cd1e783a1" },
} as const;
