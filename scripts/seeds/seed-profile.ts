import { join } from "node:path";
import { createProfileSession } from "../../src/backend/profiles/profile-session.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../src/backend/storage/configuration/credential-store.js";
import { logAppendError } from "../../src/backend/storage/events/log-mutations.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { openLogDatabases } from "../../src/backend/storage/sqlite/profile-local-databases.js";
import { capturedInstantClock } from "../../src/rules/time/clock.js";

export function openSeedWorkspace(machine: RuntimeAdmission, at: string): string {
  const registry = machine.readProfileRegistry();
  if (registry.profiles.length !== 0 || registry.activeProfileId !== null || machine.machine.readProfileOperations().length !== 0) {
    throw new Error("seed-workspace-not-empty");
  }
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot });
  try {
    const active = session.openInstallationPerson({ at, createWorkspace: true });
    if (active.state !== "active") throw new Error(active.code);
    return active.profileId;
  } finally { session.close(); }
}

export function withSeedDatabase(admission: RuntimeAdmission, seed: Readonly<{ now: Date; epoch: number }>,
  populate: (database: AuthorityDatabase) => void): void {
  const at = seed.now.toISOString();
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const database = AuthorityDatabase.open(admission, { path: join(admission.stateRoot, "state.db"),
    busyTimeoutMs: 1000, migrationOwner: "docs-demo" }, { clock: capturedInstantClock(at), credentials });
  try {
    database.bindAssistantEpoch(() => seed.epoch);
    populate(database);
  } finally { database.close(); }
}

export function withSeedLogs<Result>(database: AuthorityDatabase, stateRoot: string, write: () => Result): Result {
  const logs = openLogDatabases(join(stateRoot, "state.db"), stateRoot);
  try {
    const unbind = database.bindLogPublisher(mutation => {
      const [result] = logs.apply([mutation]).results;
      if (mutation.kind !== "append") return;
      if (result === undefined) throw new Error("seed-log-result-missing");
      const refused = logAppendError(result);
      if (refused !== undefined) throw refused;
    });
    try { return write(); } finally { unbind(); }
  } finally { logs.close(); }
}
