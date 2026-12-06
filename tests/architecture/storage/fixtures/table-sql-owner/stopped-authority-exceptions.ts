const STOPPED = "src/backend/storage/sqlite/authority-database/";

export const STOPPED_AUTHORITY_SQL = {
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
