export const STORE_WITNESS_REASONS = [
  "binding", "classification", "companions", "enrollment", "foreign", "generation", "invalid", "key", "missing",
  "missing-initial-enrollment-interrupted", "owner-required", "pin-missing", "replay", "restore-control", "root", "schema",
  "signature", "source-changed", "stale", "stale-initial-enrollment-interrupted", "transition", "unproved", "upgrade-source",
  "wal-sync", "wal-volume",
] as const;

export type StoreWitnessReason = typeof STORE_WITNESS_REASONS[number];
