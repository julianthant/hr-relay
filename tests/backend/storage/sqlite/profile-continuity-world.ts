import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { reconcileStoppedLogout } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createProfileSessionPorts } from "../../../../src/backend/profiles/profile-session.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { systemClock, type Clock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { scaledMs } from "../../../support/time-scale.js";

type BoundProfile = Awaited<ReturnType<typeof createBoundProfileFixture>>;
type ProfileSession = ReturnType<typeof createProfileSessionPorts>;
type WorldState = {
  readonly fixture: BoundProfile;
  readonly profileId: string;
  readonly clock: Clock;
  readonly sources: Map<string, AuthorityDatabase>;
  readonly completed: Map<string, { profileId: string; epoch: number }>;
  admission: BoundProfile["admission"];
  session: ProfileSession;
};

function newSession(state: Omit<WorldState, "session">): ProfileSession {
  const { fixture, profileId, clock, sources, completed } = state;
  return createProfileSessionPorts({ admission: fixture.machine, machineRoot: fixture.machine.stateRoot,
    activity: { hasUnquiescedWork: () => false },
    prepareLogout(id, owner) {
      const database = AuthorityDatabase.open(owner, { path: fixture.path, busyTimeoutMs: 250, migrationOwner: "restore-continuity-logout" },
        { clock, credentials: createCredentialStore({ admission: owner, stateRoot: owner.stateRoot }) });
      sources.set(id, database);
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
    },
    closeStorage(id) { sources.get(id)?.close(); },
    prepareLogoutContinuation(operation) { assert.equal(operation.profileId, profileId); },
    completedLogout: id => completed.get(id),
  });
}

function renewAdmission(state: WorldState, select = false) {
  if (select) createProfileRegistry(state.fixture.machine).advanceSession(state.profileId);
  state.admission = state.fixture.machine.profiles.admitProfile(state.profileId);
  return state.admission;
}

async function logOutThrough(state: WorldState, token: string) {
  const { fixture, profileId } = state;
  const result = state.session.settlement.beginErasure(token, { at: "2026-10-21T12:01:00.000Z" });
  assert.equal(result.state, "cancelling");
  if (result.state !== "cancelling") throw new Error("fixture logout did not produce its actual operation");
  const operation = LogoutOperationSchema.parse(JSON.parse(readFileSync(join(fixture.machine.stateRoot, "machine", "operations", `${result.operationId}.json`), "utf8")));
  const database = state.sources.get(profileId);
  assert.ok(database);
  const stopped = await database.logout.settlePendingLogout(fixture.machine, operation, { browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });
  await stopped.complete();
  state.completed.set(operation.operationId, { profileId, epoch: operation.sessionGeneration + 1 });
  stopped.dispose();
  return state.session.settlement.resumeLogout(operation.operationId);
}

function signInThrough(state: WorldState) {
  state.session = newSession(state);
  const result = state.session.session.openInstallationPerson({ at: "2026-10-21T12:00:00.000Z" });
  assert.equal(result.state, "active");
  if (result.state !== "active") throw new Error("fixture-sign-in-refused");
  renewAdmission(state);
  return result;
}

async function backUp(state: WorldState) {
  const { fixture, admission, clock } = state;
  const database = AuthorityDatabase.open(admission, { path: fixture.path, busyTimeoutMs: 250, migrationOwner: "restore-continuity" }, { clock });
  try {
    const report = await new AuthorityBackupService(admission, database.backup, { directory: join(fixture.stateRoot, "backups", "authority") }, clock)
      .request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
    const manifest = report.manifests[0];
    assert.ok(manifest);
    return join(fixture.stateRoot, "backups", "authority", manifest.backupFileName + ".manifest.json");
  } finally { database.close(); }
}

function credentialStore(state: WorldState) {
  return createCredentialStore({ admission: state.admission, stateRoot: state.fixture.stateRoot });
}

type RestoreInput = { state: WorldState; processLockRoot: string; projection: (path: string) => Promise<void>; replace: typeof renameSync };

function restoreService({ state, processLockRoot, projection, replace }: RestoreInput) {
  const { fixture, admission, clock } = state;
  return new OfflineAuthorityRestoreService(profileBrowserClosure, admission,
    { authorityPath: fixture.path, suspectDirectory: join(fixture.stateRoot, "backups", "suspects"), busyTimeoutMs: 250, processLockRoot},
    projection, clock, { copyFile: copyFileSync, atomicReplace: replace }, credentialStore(state));
}

function controllerCloser(state: WorldState): () => Promise<void> {
  let controllerClosure: Promise<void> | undefined;
  return () => controllerClosure ??= (async () => {
    await state.session.session.closeOnboarding();
    state.session.session.close();
    await state.fixture.closeController();
  })();
}

export async function world(clock: Clock = systemClock) {
  const fixture = await createBoundProfileFixture();
  const profileId = fixture.admission.profileBinding.profileId;
  const headPath = join(fixture.machine.stateRoot, "machine", "credential-keys", profileId + ".json");
  const processLockRoot = join(fixture.workspace, rebuildRuntimeIsolation.processLockRoot);
  const base = { fixture, profileId, clock, sources: new Map<string, AuthorityDatabase>(),
    completed: new Map<string, { profileId: string; epoch: number }>(), admission: fixture.admission };
  const state: WorldState = { ...base, session: newSession(base) };
  return { ...fixture, profileId, headPath, processLockRoot,
    renew: (select = false) => renewAdmission(state, select),
    store: () => credentialStore(state),
    session: () => state.session.session,
    signIn: () => signInThrough(state),
    logout: (token: string) => logOutThrough(state, token),
    backup: () => backUp(state),
    operation: () => state.admission.machine.acquireOfflineMaintenance(),
    restore: (projection: (path: string) => Promise<void> = async () => {}, replace = renameSync) => restoreService({ state, processLockRoot, projection, replace }),
    closeController: controllerCloser(state),
    current: () => state.admission };
}

export async function waitForFile(path: string) {
  const deadline = Date.now() + scaledMs(10_000);
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error("synthetic-child-barrier-unreached");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function closeCustodyFixture(close: () => Promise<void>, primary: { error: unknown } | undefined): Promise<void> {
  try { await close(); }
  catch (error) { throw new AggregateError(primary === undefined ? [error] : [primary.error, error], "completed-custody-fixture-close-failed", { cause: error }); }
  if (primary !== undefined) throw primary.error;
}
