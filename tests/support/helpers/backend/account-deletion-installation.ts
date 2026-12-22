import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { composeHistoricalRuntime } from "./historical-runtime.js";
import { BOUND_FIXTURE_SIGN_IN } from "../fixture-onboarding.js";
import { profileProcessQuery } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { fixturePerson } from "./historical-profile.js";
import { DatabaseSync } from "node:sqlite";
import { WRITE_INTENT_ATTEMPTING } from "../../fixtures/phase1c-contract-fixtures.js";
import assert from "node:assert/strict";
import nativeFs, { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { syntheticOnboardingDuo } from "../admission-fixture.js";

type Active = Extract<Awaited<ReturnType<typeof fixturePerson>>, { state: "active" }>;

async function retainBackup(runtime: ReturnType<typeof composeHistoricalRuntime>, machine: RuntimeAdmission, active: Active) {
  const context = runtime.storage.selectedContext(active.token), directory = join(machine.stateRoot, "profiles", active.profileId, "backups", "authority");
  const backup = await new AuthorityBackupService(context.admission, context.database.backup, { directory }, systemClock)
    .request({ trigger: "schema-migration", requiredGeneration: context.database.getMeta().authorityGeneration });
  assert.equal(backup.state, "verified");
  const manifest = backup.manifests.at(-1);
  assert.ok(manifest);
  return join(directory, manifest.backupFileName);
}

export async function accountDeletionInstallation(email: string = BOUND_FIXTURE_SIGN_IN.email) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "account-deletion-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ admission: machine, clock: systemClock, hostFacts: { primaryDisplay: null }, onboardingDuo: syntheticOnboardingDuo() });
  async function signUp() {
    const active = await fixturePerson(machine, runtime.historical, { firstName: "Fixture", lastName: "Operator", email,
      password: "disposable-fixture-password", createdAt: systemClock.now().toISOString() });
    if (active.state !== "active") throw new Error("actual signup required");
    return active;
  }
  async function logOut(active: Active) {
    await runtime.logout.drainForLogout(active.token);
    const pending = runtime.storage.settlement.beginErasure(active.token, { at: systemClock.now().toISOString() });
    if (pending.state !== "cancelling" || pending.operationId === undefined) throw new Error("actual logout required");
    await runtime.logout.awaitClosurePreparation(active.profileId);
    assert.equal(runtime.storage.settlement.resumeLogout(pending.operationId).state, "signed-out");
    return pending.operationId;
  }
  async function release() {
    await runtime.logout.close();
    machine.release();
    await lifetime.close();
  }
  return { workspace, runtime, signUp, logOut,
    retainBackup: (active: Active) => retainBackup(runtime, machine, active),
    get machine() { return machine; }, get lifetime() { return lifetime; },
    shareDashboard() {
      machine.release();
      machine = acquireEntrypointAdmission(workspace, "shared", lifetime);
    },
    async restart(prepareStopped?: () => void) {
      await release();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      if (prepareStopped) {
        prepareStopped();
        RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
      }
      machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    },
    async close() {
      await release();
      rmSync(workspace, { recursive: true, force: true });
    } };
}

export function syntheticProcessCensus() {
  const query = vi.spyOn(profileProcessQuery, "spawnSync").mockImplementation(command => ({ pid: 0, output: [], stderr: "", status: 0, signal: null,
    stdout: command === "/bin/ps" ? " 1 synthetic-proof\n" : "p1\nfcwd\ntDIR\nn/synthetic-other-root\n" }));
  onTestFinished(() => { query.mockRestore(); });
}

export function interruptDirectorySync(directory: string, when: () => boolean, failure: Error) {
  const expected = nativeFs.statSync(directory);
  const sync = nativeFs.fsyncSync;
  let interrupted = false;
  const spy = vi.spyOn(nativeFs, "fsyncSync").mockImplementation(fd => {
    const opened = nativeFs.fstatSync(fd);
    if (!interrupted && opened.dev === expected.dev && opened.ino === expected.ino && when()) {
      interrupted = true;
      throw failure;
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  return () => {
    spy.mockRestore();
    syncBuiltinESMExports();
  };
}

export function insertUnresolvedWrite(root: string) {
  const database = new DatabaseSync(join(root, "state.db"));
  try {
    const intent = WRITE_INTENT_ATTEMPTING;
    database.prepare("INSERT INTO write_intents (id,system,idempotency_key,idempotency_key_digest,status,generation,run_id,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(intent.writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status, intent.generation,
        intent.runId, JSON.stringify(intent), intent.createdAt, intent.updatedAt);
  } finally { database.close(); }
}
