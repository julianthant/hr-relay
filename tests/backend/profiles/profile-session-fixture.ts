import { profileBrowserClosure } from "../../../src/backend/runtime/browser/profile-browser-closure.js";
import { reconcileStoppedLogout } from "../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { LogoutOperationSchema } from "../../../src/models/profiles/profile.js";
import { runtimeLifetimeLock } from "../../support/helpers/backend/runtime-lifetime.js";
import { createSyntheticProfileSession as realCreateProfileSession } from "../../support/helpers/admission-fixture.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";

type TestSession = ReturnType<typeof realCreateProfileSession>;

type SessionInput = Omit<Parameters<typeof realCreateProfileSession>[0], "admission">;

type SessionResources = {
  machineAdmissions: Map<string, RuntimeAdmission>;
  sessionOwners: Set<TestSession>;
  settleSessions: WeakMap<TestSession, (operationId: string) => Promise<void>>;
};

function openSession(input: SessionInput, resources: SessionResources) {
  const { machineAdmissions, sessionOwners, settleSessions } = resources;
  const admission = machineAdmissions.get(input.machineRoot);
  if (admission === undefined) throw new Error("profile fixture machine admission missing");
  const databases = new Map<string, AuthorityDatabase>(), completed = new Map<string, { profileId: string; epoch: number }>();
  const session = realCreateProfileSession({ ...input, admission,
    prepareLogout(profileId, owner) {
      let database = databases.get(profileId);
      if (database === undefined) {
        database = AuthorityDatabase.open(owner, { path: join(owner.stateRoot, "state.db"), busyTimeoutMs: 1000, migrationOwner: "profile-session-test" },
          { clock: input.clock ?? systemClock, credentials: createCredentialStore({ admission: owner, stateRoot: owner.stateRoot }) });
        databases.set(profileId, database);
      }
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error): never { throw error; } };
    },
    prepareLogoutContinuation() {},
    completedLogout: operationId => completed.get(operationId),
    closeStorage(profileId) { databases.get(profileId)?.close(); databases.delete(profileId); },
    activity: input.activity ?? { hasUnquiescedWork: () => false },
  });
  settleSessions.set(session, async operationId => {
    const operation = LogoutOperationSchema.parse(JSON.parse(readFileSync(join(input.machineRoot, "machine", "operations", `${operationId}.json`), "utf8")));
    if (input.activity?.hasUnquiescedWork(operation.profileId)) return;
    const database = databases.get(operation.profileId);
    if (database === undefined) throw new Error("fixture logout native source missing");
    const stopped = await database.logout.settlePendingLogout(admission, operation, { browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });
    await stopped.complete();
    completed.set(operationId, { profileId: operation.profileId, epoch: operation.sessionGeneration + 1 });
    stopped.dispose();
  });
  sessionOwners.add(session);
  return session;
}

export function useProfileSessionFixture() {
  const machineAdmissions = new Map<string, RuntimeAdmission>();
  const sessionOwners = new Set<TestSession>();
  const settleSessions = new WeakMap<TestSession, (operationId: string) => Promise<void>>();
  async function settleLogout(session: TestSession, result: ReturnType<TestSession["settlement"]["beginErasure"]>) {
    if (result.state !== "cancelling" || result.operationId === undefined) return result;
    const settle = settleSessions.get(session);
    if (settle === undefined) throw new Error("fixture logout owner missing");
    await settle(result.operationId);
    return session.settlement.resumeLogout(result.operationId);
  }

  const roots: string[] = [];
  afterEach(async () => {
    for (const session of sessionOwners) await session.close();
    sessionOwners.clear();
    for (const admission of machineAdmissions.values()) admission.release();
    machineAdmissions.clear();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  async function temp(): Promise<string> {
    const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "hr-profiles-")));
    roots.push(root);
    const lifetime = await runtimeLifetimeLock();
    const admission = acquireEntrypointAdmission(root, "shared", lifetime);
    mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
    machineAdmissions.set(admission.stateRoot, admission);
    return admission.stateRoot;
  }

  return {
    createProfileSession: (input: SessionInput) => openSession(input, { machineAdmissions, sessionOwners, settleSessions }),
    machineAdmissions,
    sessionOwners,
    settleLogout,
    temp,
  };
}
