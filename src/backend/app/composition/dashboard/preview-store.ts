import { lstatSync } from "node:fs";
import { join } from "node:path";
import { profileAccount, PublicProfileStateSchema } from "../../../../models/profiles/public-profile.js";
import { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { acquireInstallation } from "../../../storage/admission/installation.js";
import type { RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { sameDirectory } from "../../../storage/file-identity.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { readLaneSourceIdentity } from "../../../storage/sqlite/read-lane-admission.js";
import type { StartupCleanup } from "./runtime-contracts.js";

export function openPreviewStore(workspace: string, lock: RuntimeLifetimeLock, cleanups: StartupCleanup[]) {
  // An unseeded launcher store still serves the first-run screen, without initializing an installation.
  if (lstatSync(join(workspace, ".tracker"), { throwIfNoEntry: false }) === undefined) {
    return { profile: PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: true }) };
  }
  // Bind custody without running the installed profile’s startup recovery or cleanup.
  lock.initializeWorkspace(workspace, () => lock.assertStartupWorkspace(workspace));
  const machine = RuntimeAdmission.fromInstallationLease(acquireInstallation(workspace, "shared", lock, {
    machine: true, readonlyControl: true,
  }));
  cleanups.push(() => machine.release());
  const registry = machine.readProfileRegistry();
  if (registry.activeProfileId === null) {
    return { profile: PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: registry.profiles.length === 0 }) };
  }
  const row = registry.profiles.find(person => person.profileId === registry.activeProfileId);
  if (row?.lifecycle !== "ready") throw new Error("preview-profile-not-ready");
  const admission = machine.admitProfile(row.profileId);
  cleanups.push(() => admission.release());
  const path = join(admission.stateRoot, "state.db");
  const source = readLaneSourceIdentity(path);
  // The dashboard read lane's connection: opened read-only, with TEMP paging tables and no migration.
  const reads = RuntimeAdmission.forReadLane({ stateRoot: admission.stateRoot, path, binding: admission.profileBinding, checkpoint: false,
    assertSource: () => {
      admission.assertProfileRuntime();
      if (!sameDirectory(readLaneSourceIdentity(path), source)) throw new Error("preview-store-source-changed");
    } });
  const database = AuthorityDatabase.openReadLaneNative(reads, path, 500, false);
  cleanups.push(() => database.close());
  const account = profileAccount(row, () => "unknown");
  const profile = PublicProfileStateSchema.parse({
    state: "active", profileId: row.profileId, duoState: row.duoState, epoch: registry.sessionGeneration, account,
  });
  return { profile, account, admission, database };
}
