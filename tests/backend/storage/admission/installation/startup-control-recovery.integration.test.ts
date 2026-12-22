import assert from "node:assert/strict";
import nativeFs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { AccountDeletionSchema } from "../../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../../src/backend/storage/maintenance/fixed-layout.js";
import * as profileProcessClosure from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { AuthorityBackupService } from "../../../../../src/backend/storage/sqlite/backup-service.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { composeHistoricalRuntime } from "../../../../support/helpers/backend/historical-runtime.js";
import { FakeKeyringEntry } from "../../../../support/helpers/credential-keychain-fake.js";

async function interruptedErasure() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "startup-erase-locator-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0), machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  mkdirSync(join(workspace, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const runtime = composeHistoricalRuntime({ admission: machine, clock: systemClock, hostFacts: { primaryDisplay: null }, onboardingDuo: syntheticOnboardingDuo() });
  onTestFinished(async () => { await runtime.logout.close(); machine.release(); await lifetime.close(); rmSync(workspace, { recursive: true, force: true }); });
  const active = runtime.storage.session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
  if (active.state !== "active") throw new Error("synthetic workspace profile required");
  const context = runtime.storage.selectedContext(active.token), directory = join(machine.stateRoot, "profiles", active.profileId, "backups", "authority");
  const root = context.admission.stateRoot;
  const backup = await new AuthorityBackupService(context.admission, context.database.backup, { directory }, systemClock)
    .request({ trigger: "schema-migration", requiredGeneration: context.database.getMeta().authorityGeneration });
  assert.equal(backup.state, "verified");
  await runtime.logout.drainForLogout(active.token);
  const pending = runtime.storage.settlement.beginErasure(active.token, { at: systemClock.now().toISOString() });
  if (pending.state !== "cancelling" || pending.operationId === undefined) throw new Error("synthetic logout required");
  const operationId = pending.operationId;
  await runtime.logout.awaitClosurePreparation(active.profileId);
  assert.equal(runtime.storage.settlement.resumeLogout(operationId).state, "signed-out");
  const journal = join(workspace, ".tracker", "control", "account-deletion.json");
  using census = vi.spyOn(profileProcessClosure, "proveProfileRootsUnused").mockImplementation(roots => {
    assert.deepEqual(roots, [root]);
  });
  const expected = nativeFs.statSync(dirname(journal)), failure = new Error("synthetic journal publication interruption"), sync = nativeFs.fsyncSync;
  let interrupted = false;
  const spy = vi.spyOn(nativeFs, "fsyncSync").mockImplementation(fd => {
    const opened = nativeFs.fstatSync(fd);
    if (!interrupted && opened.dev === expected.dev && opened.ino === expected.ino && existsSync(journal)) {
      interrupted = true;
      throw failure;
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => runtime.storage.settlement.deleteLoggedOutAccount(operationId), error => error instanceof Error && error.cause === failure);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  assert.equal(census.mock.calls.length, 1);
  const key = `Relay:${machine.locator.installationId}:${active.profileId}`;
  const roots = { state: machine.stateRoot, artifact: machine.artifactRoot };
  return { workspace, journal, roots, profileId: active.profileId,
    root, machineRoot: join(machine.stateRoot, "machine"),
    hasKey: () => FakeKeyringEntry.snapshot().some(([account]) => account === key),
    async restart() {
      await runtime.logout.close();
      machine.release();
      await lifetime.close();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
      return machine;
    } };
}

function fencedRefusal(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current.message === "runtime-control: locator points to a fenced source") return true;
  }
  return false;
}

it.each(["state", "artifact"] as const)("refuses startup erase replay on a fenced %s root before the key or files change", async role => {
  const f = await interruptedErasure();
  const unproved = new Error("profile-process-closure-unproved");
  let closureProved = false;
  using census = vi.spyOn(profileProcessClosure, "proveProfileRootsUnused").mockImplementation(roots => {
    assert.deepEqual(roots, [f.root]);
    if (!closureProved) throw unproved;
  });
  assert.equal(f.hasKey(), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(f.journal, "utf8")));
  assert.deepEqual([plan.cursor, plan.credentialCursor, plan.pending], [0, 0, false]);
  const fence = join(f.roots[role], ".runtime-source-fence.json");
  writeFileSync(fence, "synthetic retained fence", { flag: "wx", mode: 0o600 });
  const head = join(f.machineRoot, "credential-keys", `${f.profileId}.json`), registry = join(f.machineRoot, "profiles.json");
  const captured = { journal: readFileSync(f.journal), profile: fixedLayoutEntries(f.root), head: readFileSync(head), registry: readFileSync(registry) };
  await assert.rejects(f.restart(), fencedRefusal);
  assert.equal(census.mock.calls.length, 0);
  const assertRetained = () => {
    assert.equal(f.hasKey(), true);
    assert.deepEqual(fixedLayoutEntries(f.root), captured.profile);
    assert.deepEqual(readFileSync(head), captured.head);
    assert.deepEqual(readFileSync(registry), captured.registry);
    assert.deepEqual(readFileSync(f.journal), captured.journal);
  };
  assertRetained();
  assert.equal(readFileSync(fence, "utf8"), "synthetic retained fence");
  unlinkSync(fence);
  await assert.rejects(f.restart(), error => error instanceof Error && error.cause === unproved);
  assert.equal(census.mock.calls.length, 1);
  assertRetained();
  closureProved = true;
  const machine = await f.restart();
  assert.equal(census.mock.calls.length, 2);
  assert.equal(f.hasKey(), false);
  assert.equal(existsSync(f.journal), false);
  assert.equal(existsSync(f.root), false);
  assert.deepEqual(machine.readProfileRegistry().profiles, []);
});
