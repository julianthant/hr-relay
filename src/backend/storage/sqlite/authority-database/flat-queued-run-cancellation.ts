import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { InstallationLease } from "../../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../../admission/process-root.js";
import { assertCredentialCopyResourcesClosed } from "../../maintenance/profile-custody.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { existingDatabaseLocation } from "../authority-connection.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import { flatQueuedRunCancellationInventory } from "../authority-stopped-reads.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { cancelQueuedRun } from "./flat-queued-run-settlement.js";

/** The queued runs a flat native6 database would cancel offline, with their capture digest. */
export async function readFlatQueuedRunCancellation(path: string) {
  return withReadonlyAuthoritySnapshot(path, database => flatQueuedRunCancellationInventory(database, join(dirname(path), "artifacts"), assertCredentialCopyResourcesClosed));
}

type CancellationScope = Readonly<{ database: DatabaseSync; path: string; expectedDigest: string; clock: Clock; assertHeld: () => void }>;

function cancelCapturedRuns({ database, path, expectedDigest, clock, assertHeld }: CancellationScope): string[] {
  const inventory = flatQueuedRunCancellationInventory(database, join(dirname(path), "artifacts"), assertCredentialCopyResourcesClosed);
  if (inventory.digest !== expectedDigest) throw new Error("queued-run-cancellation-capture-changed");
  const now = clock.now().toISOString();
  for (const current of inventory.candidates) cancelQueuedRun(database, current, now, clock);
  if (inventory.candidates.length > 0) database.prepare("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=NULL,search_state='invalid',updated_at=? WHERE id=1").run(now);
  inspectNativeAuthority(database, 6); assertHeld();
  database.exec("COMMIT");
  return inventory.candidates.map(run => run.envelope.runId);
}

function cancelInTransaction(scope: CancellationScope, lease: InstallationLease, restore: OfflineMaintenanceOperation): string[] {
  const { database } = scope;
  database.exec("BEGIN IMMEDIATE");
  try {
    return cancelCapturedRuns(scope);
  } catch (error) {
    try { database.exec("ROLLBACK"); }
    catch (rollback) { throw retainAuthoritySourceClosure([error, rollback], { database, admission: lease, restore }); }
    throw error;
  }
}

type CancellationInput = Readonly<{ browserClosure: ProfileBrowserClosure; lease: InstallationLease; restore: OfflineMaintenanceOperation;
  expectedDigest: string; clock: Clock }>;

async function heldCancellationSource({ browserClosure, lease, restore, expectedDigest, clock }: CancellationInput) {
  const { assertInstallationLease: assertLease, inspectFlatOfflineRunMaintenance } = await import("../../admission/installation.js");
  const assertInstallationLease: typeof import("../../admission/installation.js").assertInstallationLease = assertLease;
  const { probeFlatBrowserInventoryClosed } = await import("../../maintenance/profile-inventory.js");
  assertInstallationLease(lease);
  if (lease.mode !== "exclusive") throw new Error("queued-run-cancellation-exclusive-required");
  const workspace = lease.readInstallationContext().workspace;
  const installation = inspectFlatOfflineRunMaintenance(workspace);
  const stateRoot = lease.locator.stateRoot, path = join(stateRoot, "state.db");
  const assertHeld = () => {
    lease.assertHeld(); assertOfflineMaintenanceForProcessRoot(restore, installation.processLockRoot);
    lease.assertOfflineMaintenance(restore);
    if (canonicalJsonStringify(inspectFlatOfflineRunMaintenance(workspace)) !== canonicalJsonStringify(installation)
      || lease.locator.installationId !== installation.installationId) throw new Error("queued-run-cancellation-installation-changed");
  };
  assertHeld(); requireDatabaseSourcePath(path);
  const initial = await readFlatQueuedRunCancellation(path);
  if (initial.digest !== expectedDigest) throw new Error("queued-run-cancellation-capture-changed");
  await probeFlatBrowserInventoryClosed(lease, restore, stateRoot, clock, browserClosure);
  assertHeld();
  return { path, assertHeld };
}

// This finite native6 command cannot grant ordinary profile runtime authority.
/** Cancels a flat native6 database's captured queued runs offline under an exclusive installation lease. */
export async function cancelQueuedRunsNative6(input: CancellationInput) {
  const { lease, restore, expectedDigest, clock } = input;
  const { path, assertHeld } = await heldCancellationSource(input);
  const database = new DatabaseSync(existingDatabaseLocation(path), { enableForeignKeyConstraints: true, allowExtension: false, timeout: 5000 });
  let runIds: string[] | undefined;
  let failure: { error: unknown } | undefined;
  try { runIds = cancelInTransaction({ database, path, expectedDigest, clock, assertHeld }, lease, restore); }
  catch (error) { failure = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(failure === undefined ? [error] : [failure.error, error], { database, admission: lease, restore }); }
  if (failure !== undefined) throw failure.error;
  if (runIds === undefined) throw new Error("queued-run-cancellation-result-unavailable");
  return runIds;
}
