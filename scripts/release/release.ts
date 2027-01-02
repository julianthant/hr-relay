export function nextReleaseTag(today: string, existing: Iterable<string>): string {
  const base = `v${today.replaceAll("-", ".")}`;
  let latest = 0;
  for (const tag of existing) {
    if (tag === base) latest = Math.max(latest, 1);
    else if (tag.startsWith(`${base}.`)) {
      const suffix = tag.slice(base.length + 1);
      if (!/^[1-9]\d*$/u.test(suffix)) continue;
      const sequence = Number(suffix);
      if (!Number.isSafeInteger(sequence) || sequence === Number.MAX_SAFE_INTEGER) {
        throw new Error("Release tag suffix exceeds the supported range.");
      }
      latest = Math.max(latest, sequence);
    }
  }
  return latest === 0 ? base : `${base}.${latest + 1}`;
}

type Step = () => void | Promise<void>;

export interface ReleaseOperations {
  printPlan: Step;
  verifyPromotion: Step;
  stopIdleDashboard: Step;
  publish: Step;
  syncStaging: Step;
  deployAndRestartDashboard: Step;
}

export async function runRelease(dryRun: boolean, ops: ReleaseOperations): Promise<void> {
  await ops.printPlan();
  await ops.verifyPromotion();
  if (dryRun) return;
  await ops.stopIdleDashboard();
  await ops.publish();
  await ops.syncStaging();
  await ops.deployAndRestartDashboard();
}

export async function waitForIdleDashboard<T extends { targets: readonly unknown[] }>(
  read: () => Promise<T>,
  wait: () => Promise<void>,
  report: (message: string) => void,
): Promise<T> {
  let current = await read();
  if (current.targets.length === 0) return current;
  report("Waiting for active dashboard runs to finish. Finish or resolve them in Relay before releasing.");
  do {
    await wait();
    current = await read();
  } while (current.targets.length > 0);
  return current;
}

const storageCodes = new Set([
  "release-matching-shutdown-backup-required", "release-backup-manifest-missing", "release-backup-source-mismatch",
  "release-backup-generation-mismatch", "release-backup-file-unsafe", "release-backup-content-mismatch",
  "authority-backup-snapshot-digest-mismatch", "authority-backup-snapshot-wal-not-empty", "backup-profile-binding-mismatch",
  "backup-profile-binding-required", "backup-log-files-required", "release-browser-custody-unproved", "release-browser-closure-uncertain",
  "release-sign-out-unfinished", "release-profile-control-interrupted", "release-installation-control-missing",
  "release-authority-schema-unsupported", "release-authority-membership-mismatch", "release-authority-witness-mismatch",
  "release-unexpected-store-enrollment", "release-unexpected-profile-logs", "release-person-lookup-workspace-required",
  "release-stopped-store-witness-interrupted", "release-stopped-store-witness-missing", "release-profile-registry-membership-invalid",
  "release-onboarding-proof-missing", "profile-process-closure-unproved", "profile-registry-continuity-mismatch",
  "profile-control-upgrade-verifier-membership", "profile-login-upgrade-key-ambiguous", "profile-login-upgrade-obsolete-files",
  "profile-authority-seal-key-invalid", "profile-registry-evidence-missing", "browser-registry-installation-mismatch",
  "profile-login-upgrade-retained-verifier-stage", "profile-login-upgrade-backup-changed", "profile-login-upgrade-pending-unsupported",
  "profile-registry-installation-mismatch", "profile-operation-identity-mismatch", "authority-readonly-source-changed",
  "authority-backup-source-missing", "authority-readonly-source-journal-unsettled", "authority-native-schema-shape-mismatch",
  "stopped-store-witness-missing", "stopped-store-witness-stale", "fixed-layout-startup-recovery-required",
  "authority-backup-upgrade-temp-root-refused", "authority-backup-upgrade-source-schema-mismatch", "authority-source-closure-unproved",
  "STORAGE_STOPPED_STORE_WITNESS_REFUSED", "STORAGE_PROFILE_FORMAT_UNSUPPORTED", "STORAGE_PROFILE_NEWER_VERSION",
  "ENOENT", "EACCES", "EPERM", "ENOSPC", "EIO", "ERR_SQLITE_ERROR", "authority-schema-mismatch",
]);

function storageCode(error: Error): string {
  const message = error.message.replace(/^runtime-control: /u, "");
  if (storageCodes.has(message)) return message;
  if (message.startsWith("workbook-no-versions-historical-reference-unresolvable: ")) return "workbook-no-versions-historical-reference-unresolvable";
  if (message.startsWith("existing database application_id ")) return "authority-application-id-mismatch";
  if (message === "Person Lookup workspace ownership is ambiguous.") return "workspace-owner-ambiguous";
  if (message === "Person Lookup workspace owner is unavailable.") return "workspace-owner-unavailable";
  if (message === "Person Lookup workspace has an unfinished profile operation.") return "workspace-operation-unfinished";
  if (message === "file is not a database") return "invalid-authority-database";
  if (error instanceof SyntaxError) return "invalid-storage-json";
  if (error.name === "ZodError") return "invalid-storage-format";
  if ("code" in error && typeof error.code === "string" && storageCodes.has(error.code)) return error.code;
  return "storage-check-failed";
}

function storageCauses(cause: unknown): string {
  const pending = new Set<unknown>([cause]);
  const codes = new Set<string>();
  for (const item of pending) {
    if (!(item instanceof Error)) continue;
    codes.add(storageCode(item));
    if (item.cause !== undefined) pending.add(item.cause);
    if (item instanceof AggregateError) for (const member of item.errors) pending.add(member);
  }
  return [...codes].join(", ") || "storage-check-failed";
}

export function releaseFailureLine(error: unknown): string {
  if (error instanceof Error && error.name === "ProductionStoragePreflightError") {
    return `Release stopped. ${storageCauses(error.cause)}. ${error.message}\n`;
  }
  return `Release stopped. ${error instanceof Error ? error.message : "Release failed."}\n`;
}
