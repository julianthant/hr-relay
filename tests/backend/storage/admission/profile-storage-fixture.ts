import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { randomUUID } from "node:crypto";
import fs, { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { createSyntheticProfileSession as createProfileSession } from "../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

type ProfileFields = Readonly<Record<"firstName" | "lastName" | "email" | "password" | "createdAt", string>>;
export type ProfileStorageFixture = Awaited<ReturnType<typeof openProfileStorageFixture>>;

export async function openProfileStorageFixture(fields: ProfileFields) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "profile-admission-")));
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  fs.mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  let busy = false;
  let logoutDatabase: AuthorityDatabase | undefined;
  const session = createProfileSession({ admission: machine, machineRoot: machine.stateRoot,
    activity: { hasUnquiescedWork: () => busy },
    prepareLogout: (_profileId, owner) => {
      logoutDatabase = AuthorityDatabase.open(owner, { path: join(owner.stateRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "actual-logout-source" }, systemClock,
        undefined, undefined, undefined, createCredentialStore({ admission: owner, stateRoot: owner.stateRoot }));
      return { source: logoutDatabase.logout.capturePendingLogoutSource(), intentFailed(error: unknown): never {
        throw error instanceof Error ? error : new AggregateError([error], "logout-intent-publication-failed", { cause: error });
      } };
    } });
  const registry = createProfileRegistry(machine);
  return {
    workspace, lifetime, machine, session, registry, fields,
    busy() { busy = true; },
    closeLogoutSource() {
      logoutDatabase?.close();
      logoutDatabase = undefined;
    },
    async cleanup() {
      await session.close();
      logoutDatabase?.close();
      machine.release();
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

export function replaceProfileBinding(path: string) {
  const raw = new DatabaseSync(path);
  try {
    raw.exec("DROP TRIGGER database_states_binding_immutable");
    raw.prepare("UPDATE database_states SET profile_id=? WHERE id=1").run(randomUUID());
  } finally { raw.close(); }
}

export function restoreProfileBinding(path: string, profileId: string) {
  const raw = new DatabaseSync(path);
  try {
    raw.prepare("UPDATE database_states SET profile_id=? WHERE id=1").run(profileId);
    raw.exec("CREATE TRIGGER database_states_binding_immutable BEFORE UPDATE OF installation_id,profile_id ON database_states BEGIN SELECT RAISE(ABORT,'profile-database-binding-immutable'); END;");
  } finally { raw.close(); }
}
