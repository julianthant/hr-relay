export interface CommandRecoveryEntry {
  readonly inFlightKey: string;
  readonly label: string;
  readonly targets: readonly { runId: string; title: string; expectedVersion: number }[];
  readonly detail?: string;
}

export const recoveryTitle = (entry: CommandRecoveryEntry) => `${entry.label.replace(/ requested$/u, "")}: outcome unknown`;
export const recoveryDetail = (entry: CommandRecoveryEntry) => `${entry.targets.length} ${entry.targets.length === 1 ? "run" : "runs"}`;
export const recoveryToastTitle = (entry: CommandRecoveryEntry) => {
  const action = entry.label.replace(/ requested$/u, "").replace(/ run$/iu, "");
  return entry.targets.length === 0 ? `${action} not confirmed yet` : `${action} not confirmed for ${recoveryDetail(entry)}`;
};
