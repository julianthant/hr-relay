import * as archiveFiles from "../../../../src/backend/storage/maintenance/existing-data-backup-files.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { composeHistoricalRuntime } from "../../../support/helpers/backend/historical-runtime.js";
import { withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import { acquireFlatArchiveFixture } from "../../../support/helpers/storage/flat-archive-admission.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { FlatStartCleanIntentSchema } from "../../../../src/backend/storage/maintenance/flat-start-clean.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";
import assert from "node:assert/strict";
import nativeFs, { existsSync, readFileSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { acquireDashboardEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { retainedStorageBackup, StorageBackupSchema, file, hash } from "../../../../src/backend/storage/maintenance/existing-data-backup-files.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createHistoricalFlatProfileFixture } from "../../../support/fixtures/storage/historical-flat-profile-fixture.js";

async function assertFreshWorkspace(machine: Awaited<ReturnType<typeof acquireDashboardEntrypointAdmission>>) {
  const profile = composeHistoricalRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: systemClock });
  try {
    const draft = profile.historical.signUp(withFixtureUcpath({ firstName: "Fresh", lastName: "Fixture",
      email: "fresh-fixture@ucsd.edu", password: "disposable-new-password", createdAt: systemClock.now().toISOString() }));
    assert.equal(draft.state, "onboarding");
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
    if (draft.state !== "onboarding") throw new Error("fresh draft required");
    assert.deepEqual(await profile.storage.session.cancelOnboarding(draft.token, draft.operationId), { state: "signed-out" });
    assert.equal(existsSync(join(machine.stateRoot, "profiles", draft.profileId)), false);
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
    const opened = profile.storage.session.openInstallationPerson({ at: systemClock.now().toISOString(), createWorkspace: true });
    assert.equal(opened.state, "active");
    assert.notEqual(opened.profileId, draft.profileId);
    const { profiles } = machine.readProfileRegistry();
    assert.deepEqual(profiles.map(row => row.profileId), [opened.profileId]);
    assert.equal(profiles[0]?.registration.workspace, true);
    assert.equal(profiles[0]?.duoState, "not-set-up");
    return profiles;
  } finally { await profile.logout.close(); }
}

it("backs up a flat store without credentials, starts empty, and opens a fresh workspace", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const machine = await acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime);
    let registered: Awaited<ReturnType<typeof assertFreshWorkspace>>;
    try {
      assert.equal(machine.machine.requiresFlatStoreMigration(), false);
      assert.deepEqual(machine.readProfileRegistry().profiles, []);
      assert.equal(existsSync(f.databasePath), false);
      assert.equal(existsSync(join(f.stateRoot, "credentials")), false);
      const reference = retainedStorageBackup(f.workspace, machine.locator.installationId); assert.ok(reference);
      const record = StorageBackupSchema.parse(JSON.parse(file(reference.backupPath).bytes.toString("utf8")));
      assert.equal(record.files.some(entry => entry.path.startsWith("profile/credentials/")), false);
      assert.ok(record.files.some(entry => entry.path === "profile/state.db"));
      assert.equal(record.kind, "flat-native6-archive");
      assert.equal(existsSync(join(f.workspace, ".tracker", "control", "flat-start-clean.json")), false);
      const completed = FlatStartCleanIntentSchema.parse(JSON.parse(readFileSync(join(f.workspace, ".tracker", "control", "flat-start-clean-complete.json"), "utf8")));
      assert.equal(completed.phase, "complete"); assert.equal(completed.operationId, record.operationId);
      assert.ok(completed.result);
      assert.equal(completed.result.registryDigest, hash(Buffer.from(canonicalJsonStringify(machine.readProfileRegistry()))));
      registered = await assertFreshWorkspace(machine);
    } finally { machine.release(); }
    await f.lifetime.close();
    assert.deepEqual((await restartReset(f.workspace)).profiles, registered);
  } finally { await f.close(); }
});

for (const fault of ["write", "verification"] as const) {
  it(`refuses startup on backup ${fault} failure and retains all source data`, async () => {
    const f = await createHistoricalFlatProfileFixture(), before = readFileSync(f.databasePath), artifact = readFileSync(f.artifact), credentials = readFileSync(f.protectedPath);
    const write = nativeFs.writeFileSync;
    let faultInjected = false;
    const writeSpy = vi.spyOn(nativeFs, "writeFileSync").mockImplementation((path, data, options) => {
      if (fault === "write" && String(path).includes("storage-backups") && String(path).endsWith("source.json")) {
        faultInjected = true;
        throw new Error("fixture backup write failure");
      }
      write(path, data, options);
      if (fault === "verification" && String(path).includes("storage-backups/") && String(path).endsWith("backup.json")) {
        write(path, "{}", { mode: 0o600 });
        faultInjected = true;
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime), error => error instanceof Error && "code" in error && error.code === "PROFILE_FLAT_STORE_MIGRATION_FAILED");
      assert.equal(faultInjected, true, `fixture backup ${fault} fault must be injected`);
      assert.deepEqual(readFileSync(f.databasePath), before);
      assert.deepEqual(readFileSync(f.artifact), artifact);
      assert.deepEqual(readFileSync(f.protectedPath), credentials);
      assert.equal(existsSync(join(f.stateRoot, "credentials")), true);
      assert.equal(existsSync(join(f.stateRoot, "machine")), false);
      assert.equal(existsSync(join(f.workspace, ".tracker", "control", "profile-registry.json")), false);
      assert.equal(readdirSync(join(f.stateRoot, "artifacts")).length > 0, true);
    } finally { writeSpy.mockRestore(); syncBuiltinESMExports(); await f.close(); }
  });
}

for (const boundary of ["database", "registry", "completion"] as const) for (const tampered of [false, true]) {
  it(`${tampered ? "refuses changed backup binding" : "resumes verified migration"} after interrupted ${boundary} removal or publication`, async () => {
    const f = await createHistoricalFlatProfileFixture(), unlink = nativeFs.unlinkSync, rename = nativeFs.renameSync;
    let interrupted = false;
    const unlinkSpy = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
      unlink(path);
      if (!interrupted && boundary === "database" && String(path) === f.databasePath) { interrupted = true; throw new Error("fixture migration interrupted"); }
    });
    const renameSpy = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, destination) => {
      if (!interrupted && boundary === "completion" && String(destination) === join(f.workspace, ".tracker", "control", "flat-start-clean-complete.json")) {
        interrupted = true; throw new Error("fixture completion interrupted");
      }
      rename(source, destination);
      if (!interrupted && boundary === "registry" && String(destination) === join(f.stateRoot, "machine", "profiles.json")) { interrupted = true; throw new Error("fixture migration interrupted"); }
    });
    syncBuiltinESMExports();
    try { await assert.rejects(acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime)); }
    finally { unlinkSpy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports(); }
    try {
      assert.equal(interrupted, true);
      if (tampered) {
        const path = join(f.workspace, ".tracker", "control", "flat-start-clean.json");
        const original = readFileSync(path, "utf8");
        const changed = original.replace(/("backupDigest"\s*:\s*")[a-f0-9]{64}/u, (_match, prefix: string) => `${prefix}${"0".repeat(64)}`);
        assert.notEqual(changed, original);
        nativeFs.writeFileSync(path, changed, { mode: 0o600 });
        const before = storageTree(f.workspace);
        await assert.rejects(acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime), /storage-backup-binding-refused/u);
        assert.deepEqual(storageTree(f.workspace), before);
        return;
      }
      const machine = await acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime);
      try {
        assert.deepEqual(machine.readProfileRegistry().profiles, []);
        assert.ok(retainedStorageBackup(f.workspace, machine.locator.installationId));
        assert.equal(existsSync(f.databasePath), false);
        assert.equal(existsSync(join(f.workspace, ".tracker", "control", "flat-start-clean.json")), false);
      } finally { machine.release(); }
    } finally { await f.close(); }
  });
}

for (const change of ["missing-later", "unknown-member", "pepper"] as const) {
  it(`refuses ${change} after an authorized unlink without erasing another member or probing a browser`, async () => {
    const f = await createHistoricalFlatProfileFixture(), unlink = nativeFs.unlinkSync;
    let interrupted = false;
    const spy = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
      unlink(path);
      if (!interrupted && String(path) === f.artifact) { interrupted = true; throw new Error("fixture erase interrupted"); }
    });
    syncBuiltinESMExports();
    try { await assert.rejects(acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime)); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    try {
      assert.equal(interrupted, true);
      const control = join(f.workspace, ".tracker", "control");
      const intent = FlatStartCleanIntentSchema.parse(JSON.parse(readFileSync(join(control, "flat-start-clean.json"), "utf8")));
      assert.equal(intent.pending, true);
      const parked = storageTree(f.workspace);
      await assert.rejects(acquireFlatArchiveFixture(f.workspace, f.lifetime), /flat-start-clean-pending/u);
      assert.deepEqual(storageTree(f.workspace), parked);
      if (change === "missing-later") unlink(f.databasePath);
      if (change === "unknown-member") nativeFs.writeFileSync(join(f.stateRoot, "unknown"), "unknown", { mode: 0o600 });
      if (change === "pepper") nativeFs.writeFileSync(join(control, `.flat-start-clean-${intent.operationId}.pepper`), Buffer.alloc(32), { mode: 0o600 });
      const before = storageTree(f.workspace), credentials = readFileSync(f.protectedPath);
      let probes = 0;
      await assert.rejects(acquireDashboardEntrypointAdmission({ workerDirectory: input => profileBrowserClosure.workerDirectory(input),
        async probeClosed() { probes++; throw new Error("changed source must refuse before native probe"); } }, f.workspace, "shared", f.lifetime));
      assert.equal(probes, 0); assert.deepEqual(readFileSync(f.protectedPath), credentials);
      assert.deepEqual(storageTree(f.workspace), before);
      assert.equal(existsSync(join(f.stateRoot, "machine")), false);
    } finally { await f.close(); }
  });
}

it("refuses an unbound encrypted credential layout before browser preparation or archive publication", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    nativeFs.writeFileSync(f.protectedPath, JSON.stringify({ schemaVersion: 4, algorithm: "aes-256-gcm", keyId: "unbound", ciphertext: "unknown" }), { mode: 0o600 });
    const before = storageTree(f.workspace);
    let probes = 0;
    await assert.rejects(acquireDashboardEntrypointAdmission({ workerDirectory: input => profileBrowserClosure.workerDirectory(input),
      async probeClosed() { probes++; throw new Error("unsupported layout must refuse before native probe"); } }, f.workspace, "shared", f.lifetime),
    error => error instanceof Error && "code" in error && error.code === "PROFILE_FLAT_STORE_MIGRATION_FAILED");
    assert.equal(probes, 0); assert.deepEqual(storageTree(f.workspace), before);
    assert.equal(existsSync(join(f.workspace, ".tracker", "control", "storage-backups")), false);
  } finally { await f.close(); }
});

async function predecessorReset(f: Awaited<ReturnType<typeof createHistoricalFlatProfileFixture>>) {
  const admitted = await acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime);
  admitted.release();
  await f.lifetime.close();
  const paths = stoppedLoginStore(f.stateRoot, f.workspace), control = join(f.workspace, ".tracker", "control");
  const completed = join(control, "flat-start-clean-complete.json"), journal = join(control, "flat-start-clean.json");
  const currentReceipt = FlatStartCleanIntentSchema.parse(JSON.parse(readFileSync(completed, "utf8")));
  assert.equal(currentReceipt.phase, "complete");
  assert.deepEqual(currentReceipt.result, { registryDigest: hash(Buffer.from(canonicalJsonStringify(paths.current))) });
  assert.deepEqual(JSON.parse(readFileSync(paths.marker, "utf8")), { schemaVersion: 10 });
  const receipt = FlatStartCleanIntentSchema.parse({
    ...currentReceipt, result: { registryDigest: hash(Buffer.from(canonicalJsonStringify(paths.prior))) },
  });
  nativeFs.writeFileSync(completed, JSON.stringify(receipt));
  const key = join(paths.machine, "profile-pepper"), verifier = join(paths.machine, "profile-verifiers.json");
  const stage = join(control, `.flat-start-clean-${receipt.operationId}.pepper`);
  const interrupt = (boundary: "marker" | "document" | "verifier" | "key" | "witness" | "receipt") => {
    nativeFs.renameSync(completed, journal);
    if (boundary === "receipt") return;
    const { result: _result, ...publishing } = receipt;
    nativeFs.writeFileSync(journal, JSON.stringify({ ...publishing, phase: "publishing" }));
    if (boundary === "witness") return;
    nativeFs.unlinkSync(paths.witness);
    if (boundary === "key") return;
    nativeFs.renameSync(key, stage);
    if (boundary === "verifier") return;
    nativeFs.unlinkSync(verifier);
    if (boundary === "marker") nativeFs.unlinkSync(paths.registry);
  };
  return { ...paths, completed, journal, currentReceipt, receipt, interrupt, key, verifier, stage };
}

async function restartReset(workspace: string) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
    try {
      if (stopped.machine.requiresFlatStoreMigration()) await stopped.stopped.startCleanFlatStore(profileBrowserClosure);
    } finally {
      stopped.release();
    }
    const machine = await acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, "shared", lifetime);
    try {
      return machine.readProfileRegistry();
    } finally {
      machine.release();
    }
  } finally {
    await lifetime.close();
  }
}

it.each(["marker", "document", "verifier", "key", "witness", "receipt", "completed"] as const)(
  "finishes the predecessor reset at %s and preserves its original receipt on two opens", async boundary => {
    const f = await createHistoricalFlatProfileFixture();
    try {
      const p = await predecessorReset(f), key = readFileSync(p.key), archive = readFileSync(p.receipt.backup.backupPath);
      if (boundary !== "completed") p.interrupt(boundary);
      assert.deepEqual(await restartReset(f.workspace), p.current);
      const once = storageTree(f.workspace);
      assert.deepEqual(await restartReset(f.workspace), p.current);
      assert.deepEqual(storageTree(f.workspace), once);
      assert.deepEqual(JSON.parse(readFileSync(p.completed, "utf8")), p.receipt);
      assert.deepEqual(JSON.parse(readFileSync(p.marker, "utf8")), { schemaVersion: 11 });
      assert.deepEqual(readFileSync(join(p.machine, "authority-seal-key")), key);
      assert.deepEqual(readFileSync(p.receipt.backup.backupPath), archive);
      for (const path of [p.journal, p.stage, p.key, p.verifier, p.intent]) assert.equal(existsSync(path), false);
    } finally { await f.close(); }
  });

it.each([
  ["timeline.db", false], ["dashboard.db-shm", false], ["dashboard.db", true], ["timeline.db-journal", true],
] as const)("holds a partial flat source %s at marker 10 with completed receipt %s", async (name, completed) => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const p = await predecessorReset(f);
    if (!completed) nativeFs.unlinkSync(p.completed);
    nativeFs.writeFileSync(join(f.stateRoot, name), "synthetic flat source", { flag: "wx", mode: 0o600 });
    const before = storageTree(f.workspace);
    const refusal = completed ? /profile-login-upgrade-flat-backup-binding-changed/u : /profile-login-upgrade-verified-authority-backup-required/u;
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(restartReset(f.workspace), refusal);
      assert.deepEqual(storageTree(f.workspace), before);
    }
  } finally { await f.close(); }
});

it.each(["verifier", "gap", "witness", "digest", "duplicate", "changed-key"] as const)(
  "preserves predecessor reset evidence across two cold refusals for %s", async fault => {
    const f = await createHistoricalFlatProfileFixture();
    try {
      const p = await predecessorReset(f);
      if (fault === "duplicate") nativeFs.writeFileSync(join(p.machine, "authority-seal-key"), readFileSync(p.key), { mode: 0o600 });
      else if (fault === "changed-key") nativeFs.writeFileSync(p.key, Buffer.alloc(32));
      else {
        p.interrupt(fault === "digest" ? "receipt" : "witness");
        if (fault === "digest") nativeFs.writeFileSync(p.journal, JSON.stringify(p.currentReceipt));
        if (fault === "gap") nativeFs.unlinkSync(p.registry);
        if (fault === "verifier") nativeFs.writeFileSync(p.verifier, "{}");
        if (fault === "witness") nativeFs.writeFileSync(p.witness, "{}");
      }
      const before = storageTree(f.workspace);
      await assert.rejects(restartReset(f.workspace));
      await assert.rejects(restartReset(f.workspace));
      assert.deepEqual(storageTree(f.workspace), before);
    } finally { await f.close(); }
  });

it.each(["journal", "marker"] as const)("rechecks the retained flat archive on login retirement replay after %s", async boundary => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const p = await predecessorReset(f), replace = privatePath.replacePrivateFile;
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, target) => {
      if (boundary === "journal" && target === p.intent) throw new Error("synthetic login stop");
      replace(source, target);
      if (boundary === "marker" && target === p.marker) throw new Error("synthetic login stop");
    });
    try { await assert.rejects(restartReset(f.workspace), /synthetic login stop/u); }
    finally { stop.mockRestore(); }
    const fence = join(f.stateRoot, ".runtime-source-fence.json");
    nativeFs.writeFileSync(fence, "retained", { flag: "wx", mode: 0o600 });
    const fenced = storageTree(f.workspace);
    await assert.rejects(restartReset(f.workspace), /locator points to a fenced source/u);
    assert.deepEqual(storageTree(f.workspace), fenced);
    nativeFs.unlinkSync(fence);
    const archive = readFileSync(p.receipt.backup.backupPath);
    nativeFs.writeFileSync(p.receipt.backup.backupPath, Buffer.concat([archive, Buffer.from("\n")]));
    const before = storageTree(f.workspace);
    await assert.rejects(restartReset(f.workspace), /storage-backup/u);
    assert.deepEqual(storageTree(f.workspace), before);
    nativeFs.writeFileSync(p.receipt.backup.backupPath, archive);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    const once = storageTree(f.workspace);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    assert.deepEqual(storageTree(f.workspace), once);
  } finally { await f.close(); }
});

it("resumes a reset stopped before marker selection and again after current marker publication", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const p = await predecessorReset(f), replace = privatePath.replacePrivateFile;
    p.interrupt("marker");
    nativeFs.unlinkSync(p.marker);
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
      replace(source, path);
      if (path === p.marker) throw new Error("synthetic marker stop");
    });
    try {
      await assert.rejects(restartReset(f.workspace));
    } finally {
      stop.mockRestore();
    }
    assert.deepEqual(JSON.parse(readFileSync(p.marker, "utf8")), { schemaVersion: 11 });
    assert.ok(existsSync(p.stage));
    assert.equal(existsSync(p.registry), false);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    assert.deepEqual(JSON.parse(readFileSync(p.completed, "utf8")), p.currentReceipt);
  } finally { await f.close(); }
});

it.each(["key", "marker"] as const)("keeps the reset receipt through a second stop after login %s publication", async boundary => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const p = await predecessorReset(f), sync = privatePath.fsyncPath, key = readFileSync(p.key);
    p.interrupt("receipt");
    const stop = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
      sync(path, mode);
      if (path !== p.machine || !existsSync(p.intent)) return;
      const current = readFileSync(p.marker, "utf8").trim() === JSON.stringify({ schemaVersion: 11 });
      if (boundary === "key" ? !existsSync(p.key) : current) throw new Error("synthetic conversion stop");
    });
    try {
      await assert.rejects(restartReset(f.workspace));
    } finally {
      stop.mockRestore();
    }
    assert.ok(existsSync(p.intent));
    assert.equal(existsSync(p.journal), false);
    assert.deepEqual(JSON.parse(readFileSync(p.marker, "utf8")), { schemaVersion: boundary === "key" ? 10 : 11 });
    const completed = readFileSync(p.completed);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    assert.deepEqual(await restartReset(f.workspace), p.current);
    assert.deepEqual(readFileSync(p.completed), completed);
    assert.deepEqual(readFileSync(join(p.machine, "authority-seal-key")), key);
    assert.equal(existsSync(p.intent), false);
  } finally { await f.close(); }
});

function unprovedClosure(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "PROFILE_FLAT_STORE_MIGRATION_FAILED"
    && error.cause instanceof Error && "code" in error.cause && error.cause.code === "STORAGE_BACKUP_CLOSURE_UNPROVED";
}

async function assertAdmissionRefused(f: Awaited<ReturnType<typeof createHistoricalFlatProfileFixture>>, matches?: (error: unknown) => boolean) {
  let unexpected: RuntimeAdmission | undefined;
  try {
    const attempt = acquireDashboardEntrypointAdmission(profileBrowserClosure, f.workspace, "shared", f.lifetime).then(machine => {
      unexpected = machine;
    });
    if (matches) await assert.rejects(attempt, matches);
    else await assert.rejects(attempt);
  } finally {
    unexpected?.release();
  }
}

it("refuses browser drift after flat archive publication before writing intent or erasing files", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const control = join(f.workspace, ".tracker", "control");
    const archives = join(control, "storage-backups");
    const sync = privatePath.fsyncPath;
    using spy = vi.spyOn(privatePath, "fsyncPath");
    spy.mockImplementation((path, mode) => {
      sync(path, mode);
      if (path !== archives || !readdirSync(path).some(id => existsSync(join(path, id, "backup.json")))) return;
      queueMicrotask(() => nativeFs.mkdirSync(join(f.stateRoot, "browsers"), { mode: 0o700 }));
    });
    const before = [f.databasePath, f.artifact, f.protectedPath].map(path => readFileSync(path));
    await assertAdmissionRefused(f, unprovedClosure);
    assert.ok(existsSync(join(f.stateRoot, "browsers")));
    const installations = readdirSync(archives);
    assert.equal(installations.length, 1);
    assert.ok(installations[0]);
    assert.ok(retainedStorageBackup(f.workspace, installations[0]));
    assert.equal(existsSync(join(control, "flat-start-clean.json")), false);
    assert.equal(existsSync(join(f.stateRoot, "machine")), false);
    assert.deepEqual([f.databasePath, f.artifact, f.protectedPath].map(path => readFileSync(path)), before);
  } finally {
    await f.close();
  }
});

it("probes the pending flat source again after database deletion without copying a second archive", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    try {
      const unlink = nativeFs.unlinkSync;
      using stop = vi.spyOn(nativeFs, "unlinkSync");
      stop.mockImplementation(path => {
        unlink(path);
        if (String(path) === f.databasePath) throw new Error("synthetic database removal stop");
      });
      syncBuiltinESMExports();
      await assertAdmissionRefused(f);
    } finally {
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(f.databasePath), false);
    const control = join(f.workspace, ".tracker", "control");
    const pending = FlatStartCleanIntentSchema.parse(JSON.parse(readFileSync(join(control, "flat-start-clean.json"), "utf8")));
    assert.equal(pending.pending, true);
    using copies = vi.spyOn(archiveFiles, "writeFlatArchiveCopies");
    const probeClosed = vi.fn(profileBrowserClosure.probeClosed.bind(profileBrowserClosure));
    const machine = await acquireDashboardEntrypointAdmission({ ...profileBrowserClosure, probeClosed }, f.workspace, "shared", f.lifetime);
    try {
      assert.equal(probeClosed.mock.calls.length, 1);
      assert.deepEqual(probeClosed.mock.calls[0]?.[0].timing, pending.timing);
      assert.equal(copies.mock.calls.length, 0);
      assert.deepEqual(retainedStorageBackup(f.workspace, machine.locator.installationId), pending.backup);
      assert.equal(existsSync(join(control, "flat-start-clean.json")), false);
    } finally {
      machine.release();
    }
  } finally {
    await f.close();
  }
});

it("refuses an identical browser directory replacement during installation lock acquisition before flat erasure", async () => {
  const f = await createHistoricalFlatProfileFixture();
  try {
    const control = join(f.workspace, ".tracker", "control");
    const archives = join(control, "storage-backups");
    const lock = join(control, ".installation-mutation.lock");
    const browsers = join(f.stateRoot, "browsers");
    const original = join(f.workspace, "original-browsers");
    nativeFs.mkdirSync(browsers, { mode: 0o700 });
    const files = [f.databasePath, f.artifact, f.protectedPath];
    const before = files.map(path => readFileSync(path));
    const { openSync, opendirSync } = nativeFs;
    let acquisitions = 0;
    let lockedScans = 0;
    try {
      using open = vi.spyOn(nativeFs, "openSync");
      open.mockImplementation((...args) => {
        const [path, flags] = args;
        if (path !== lock || typeof flags !== "number" || !(flags & nativeFs.constants.O_EXCL)
          || !existsSync(archives) || !readdirSync(archives).some(id => existsSync(join(archives, id, "backup.json")))) return openSync(...args);
        if (acquisitions === 0) {
          nativeFs.renameSync(browsers, original);
          nativeFs.mkdirSync(browsers, { mode: 0o700 });
        }
        const descriptor = openSync(...args);
        acquisitions++;
        return descriptor;
      });
      using scan = vi.spyOn(nativeFs, "opendirSync");
      scan.mockImplementation((...args) => {
        if (args[0] === browsers && acquisitions === 1 && existsSync(lock)) lockedScans++;
        return opendirSync(...args);
      });
      syncBuiltinESMExports();
      await assertAdmissionRefused(f, unprovedClosure);
      assert.equal(acquisitions, 1);
      assert.ok(lockedScans >= 2);
      assert.equal(existsSync(lock), false);
      assert.notEqual(nativeFs.statSync(original).ino, nativeFs.statSync(browsers).ino);
      assert.equal(nativeFs.statSync(original).mode, nativeFs.statSync(browsers).mode);
      assert.deepEqual(readdirSync(browsers), []);
      assert.equal(existsSync(join(control, "flat-start-clean.json")), false);
      assert.equal(existsSync(join(control, "flat-start-clean-complete.json")), false);
      assert.equal(existsSync(join(f.stateRoot, "machine")), false);
      assert.deepEqual(files.map(path => readFileSync(path)), before);
    } finally {
      syncBuiltinESMExports();
    }
  } finally {
    await f.close();
  }
});
