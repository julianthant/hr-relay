import assert from "node:assert/strict";
import { fixturePerson } from "./historical-profile.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { reconcileStoppedLogout } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../../../src/models/config/protected-settings.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createCredentialStore, createSyntheticProfileSession } from "../admission-fixture.js";
import { registerBoundProfile, unregisterBoundProfile } from "../synthetic-database-admission.js";
import { runtimeLifetimeLock } from "./runtime-lifetime.js";

type Session = ReturnType<typeof createSyntheticProfileSession>;
type SessionInput = Omit<Parameters<typeof createSyntheticProfileSession>[0], "admission" | "machineRoot">;

async function signUp(machine: RuntimeAdmission, session: Session, fields: { firstName: string; lastName: string; email: string; password: string; createdAt: string }) {
  const active = await fixturePerson(machine, session, fields);
  if (active.state !== "active") throw new Error(`profile-session-world sign-up ${active.state}`);
  return active;
}

function sessionLifecycle(machine: ReturnType<typeof acquireEntrypointAdmission>,
  credentialsFor: ReturnType<typeof profileCredentials>["credentialsFor"]) {
  const machineRoot = machine.stateRoot;
  const sessions = new Set<Session>();
  const settlers = new WeakMap<Session, (operationId: string) => Promise<void>>();

  function open(input: SessionInput = {}): Session {
    const databases = new Map<string, AuthorityDatabase>(), completed = new Map<string, { profileId: string; epoch: number }>();
    const session = createSyntheticProfileSession({ ...input, machineRoot, admission: machine,
      prepareLogout(profileId, owner) {
        let database = databases.get(profileId);
        if (database === undefined) {
          database = AuthorityDatabase.open(owner, { path: join(owner.stateRoot, "state.db"), busyTimeoutMs: 1000, migrationOwner: "profile-session-world" },
            { clock: input.clock ?? systemClock, credentials: credentialsFor(owner) });
          databases.set(profileId, database);
        }
        return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
      },
      prepareLogoutContinuation() {},
      completedLogout: operationId => completed.get(operationId),
      closeStorage(profileId) { databases.get(profileId)?.close(); databases.delete(profileId); },
      activity: input.activity ?? { hasUnquiescedWork: () => false },
    });
    settlers.set(session, async operationId => {
      const operation = LogoutOperationSchema.parse(JSON.parse(readFileSync(join(machineRoot, "machine", "operations", `${operationId}.json`), "utf8")));
      const database = databases.get(operation.profileId);
      if (database === undefined) throw new Error("profile-session-world logout native source missing");
      const stopped = await database.logout.settlePendingLogout(machine, operation, { browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });
      await stopped.complete();
      completed.set(operationId, { profileId: operation.profileId, epoch: operation.sessionGeneration + 1 });
      stopped.dispose();
    });
    sessions.add(session);
    return session;
  }

  async function logOut(session: Session, token: string, at: string) {
    const result = session.settlement.beginErasure(token, { at });
    if (result.state !== "cancelling" || result.operationId === undefined) return result;
    const settle = settlers.get(session);
    if (settle === undefined) throw new Error("profile-session-world logout owner missing");
    await settle(result.operationId);
    return { ...session.settlement.resumeLogout(result.operationId), operationId: result.operationId };
  }

  return { open, logOut, sessions };
}

function profileCredentials(machine: ReturnType<typeof acquireEntrypointAdmission>) {
  const machineRoot = machine.stateRoot;
  function credentialsFor(owner: RuntimeAdmission) {
    registerBoundProfile(owner, machine);
    try {
      return createCredentialStore({ stateRoot: owner.stateRoot });
    } finally {
      unregisterBoundProfile(owner);
    }
  }
  function savedLogin(profileId: string): { userId: string | undefined; password: string | undefined } {
    const owner: RuntimeAdmission = machine.profiles.admitProfile(profileId);
    try {
      const entries = credentialsFor(owner).read().entries;
      return { userId: entries.ucpathUserId?.value, password: entries.ucpathPassword?.value };
    } finally { owner.release(); }
  }

  function saveInSettings(profileId: string, entries: Partial<Record<"ucpathUserId" | "ucpathPassword" | "sharepointOnboardingRosterUrl", { set: string } | { clear: true }>>): void {
    const owner: RuntimeAdmission = machine.profiles.admitProfile(profileId);
    try {
      const store = credentialsFor(owner);
      const applied = store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), commandFingerprint: "b".repeat(64), expectedRevision: store.read().revision,
        protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(), updatedAt: "2026-09-06T12:30:00.000Z", entries }));
      if (applied.state !== "applied") throw new Error(`profile-session-world settings apply ${applied.state}`);
    } finally { owner.release(); }
  }

  function credentialBytes(profileId: string): Record<string, string> {
    const directory = join(machineRoot, "profiles", profileId, "credentials");
    const files: [string, string][] = readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name), "base64")]);
    return Object.fromEntries([...files, ["key-head", readFileSync(join(machineRoot, "machine", "credential-keys", `${profileId}.json`), "base64")]]);
  }


  return { credentialsFor, savedLogin, saveInSettings, credentialBytes };
}

export async function createProfileSessionWorld(mode: "shared" | "exclusive" = "shared") {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "hr-profiles-")));
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(root, mode, lifetime);
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const machineRoot = machine.stateRoot;
  const { credentialsFor, savedLogin, saveInSettings, credentialBytes } = profileCredentials(machine);
  const { open, logOut, sessions } = sessionLifecycle(machine, credentialsFor);
  async function close(): Promise<void> {
    try { for (const session of sessions) await session.close(); }
    finally { sessions.clear(); machine.release(); rmSync(root, { recursive: true, force: true }); }
  }

  function firstDuoDraft(session: ReturnType<typeof open>, fields: { createdAt: string; email: string; password: string }) {
    const active = session.openInstallationPerson({ at: fields.createdAt, createWorkspace: true });
    assert.ok(active.state === "active");
    const { token, profileId } = active;
    assert.throws(() => session.beginDuoReenrol(token), { code: "PROFILE_AUTHORITY_UNAVAILABLE" });
    saveInSettings(profileId, { ucpathUserId: { set: fields.email } });
    assert.throws(() => session.beginDuoReenrol(token), { code: "PROFILE_AUTHORITY_UNAVAILABLE" });
    saveInSettings(profileId, { ucpathPassword: { set: fields.password } });
    const { operationId } = session.beginDuoReenrol(token);
    return { session, profileId, token, operationId };
  }

  return { machine, machineRoot, open, firstDuoDraft, logOut, signUp: signUp.bind(null, machine), savedLogin, saveInSettings, credentialBytes, close };
}
