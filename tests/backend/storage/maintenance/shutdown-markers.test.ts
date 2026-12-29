import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { openShutdownMarkers, shutdownBackupPendingBeforeLock, upgradeShutdownMarkers } from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { readOfflineMaintenanceArtifactRoot } from "../../../../src/backend/storage/admission/installation.js";
import * as safeFiles from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";

it("refuses a relative workspace even when the pre-lock probe finds no pending debt", () => {
  assert.throws(() => shutdownBackupPendingBeforeLock("."), /workspace-invalid/u);
});

it("publishes and consumes shutdown obligations without changing either ordinary root", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-markers-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const data = join(workspace, ".tracker", "data");
  const before = readdirSync(data).sort();
  try {
    const markers = openShutdownMarkers(workspace);
    const people = ["00000000-0000-4000-8000-000000000001"];
    markers.writePending({ people, stopping: true });
    assert.deepEqual(markers.readPending(), { people, stopping: true });
    assert.equal(markers.noteStop(), true);
    assert.equal(markers.noteStop(), false);
    assert.equal(markers.consumeStop(), true);
    assert.equal(markers.consumeStop(), false);
    markers.writePending({ people });
    assert.deepEqual(JSON.parse(readFileSync(join(workspace, ".tracker", "control", "shutdown-backup.pending.json"), "utf8")), { people });
    markers.removePending();
    assert.equal(markers.readPending(), undefined);
    assert.deepEqual(readdirSync(data).sort(), before);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["absent", "replacement", "reused identity"])("binds stop cleanup to its publication with %s", async kind => {
  await stoppedWorkspace(({ workspace, control }) => {
    const stop = join(control, "stop-incomplete");
    const owner = openShutdownMarkers(workspace);
    assert.equal(owner.noteStop(), true);
    const original = safeFiles.readPrivateFile(stop, { label: "lock", maxBytes: 1 });
    assert.ok(original);
    assert.equal(openShutdownMarkers(workspace).consumeStop(), true);
    if (kind === "absent") assert.equal(owner.consumeStop(), false);
    const successor = openShutdownMarkers(workspace);
    assert.equal(successor.noteStop(), true);
    if (kind === "reused identity") {
      const read = safeFiles.readPrivateFile;
      vi.spyOn(safeFiles, "readPrivateFile").mockImplementation((path, options) => {
        const file = read(path, options);
        return path !== stop || file === undefined ? file : { ...file, identity: original.identity,
          stat: Object.assign(file.stat, { ctimeNs: "ctimeNs" in original.stat ? original.stat.ctimeNs + 1n : 1n }) };
      });
    }
    assert.equal(owner.noteStop(), false);
    if (kind === "absent") assert.equal(owner.consumeStop(), false);
    else assert.throws(() => owner.consumeStop(), /record-changed/u);
    assert.equal(readFileSync(stop, "utf8"), "");
    vi.restoreAllMocks();
    assert.equal(successor.consumeStop(), true);
    assert.equal(successor.consumeStop(), false);
    assert.equal(owner.consumeStop(), false);
    assert.equal(openShutdownMarkers(workspace).noteStop(), true);
    assert.equal(successor.consumeStop(), false);
    assert.equal(readFileSync(stop, "utf8"), "");
  });
});

async function stoppedWorkspace(body: (fixture: Readonly<{
  workspace: string;
  data: string;
  control: string;
  operation: ReturnType<RuntimeLifetimeLock["beginOfflineMaintenance"]>;
}>) => void) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-safety-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  admission.release();
  const operation = lifetime.beginOfflineMaintenance(workspace);
  try { body({ workspace, operation, data: join(workspace, ".tracker", "data"), control: join(workspace, ".tracker", "control") }); }
  finally {
    vi.restoreAllMocks();
    operation.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
}

it("refuses copied and released offline authority before reading marker conversion roots", async () => {
  await stoppedWorkspace(({ operation }) => {
    assert.throws(() => readOfflineMaintenanceArtifactRoot({ ...operation }), /offline-maintenance-unissued/u);
    operation.release();
    assert.throws(() => readOfflineMaintenanceArtifactRoot(operation), /offline-maintenance-unissued/u);
  });
});

it("strictly rereads the locator on every offline artifact root request", async () => {
  await stoppedWorkspace(({ data, control, operation }) => {
    assert.equal(readOfflineMaintenanceArtifactRoot(operation), join(data, "artifacts"));
    const path = join(control, "locator.json");
    const bytes = readFileSync(path, "utf8");
    writeFileSync(path, "{}", { mode: 0o600 });
    assert.throws(() => readOfflineMaintenanceArtifactRoot(operation));
    writeFileSync(path, bytes, { mode: 0o600 });
    assert.equal(readOfflineMaintenanceArtifactRoot(operation), join(data, "artifacts"));
  });
});

it("retains predecessor debt when publisher closure exposes stale locator authority", async () => {
  await stoppedWorkspace(({ data, control, operation }) => {
    const source = join(data, "shutdown-backup.pending.json");
    const bytes = '{"people":["00000000-0000-4000-8000-000000000001"]}';
    writeFileSync(source, bytes, { mode: 0o600 });
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed: () => {
      writeFileSync(join(control, "locator.json"), "{}", { mode: 0o600 });
    } }));
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(existsSync(join(control, "shutdown-backup.pending.json")), false);
  });
});

it.each(["rename", "control flush", "data flush"] as const)("resumes exact debt after interruption at %s", async boundary => {
  await stoppedWorkspace(({ workspace, data, control, operation }) => {
    const pending = join(data, "shutdown-backup.pending.json");
    const target = join(control, "shutdown-backup.pending.json");
    const bytes = '{"people":["00000000-0000-4000-8000-000000000001"],"stopping":true}\n';
    writeFileSync(pending, bytes, { mode: 0o600 });
    writeFileSync(join(data, "stop-incomplete"), "", { mode: 0o600 });
    const flush = privatePaths.fsyncPath;
    const replace = privatePaths.replacePrivateFile;
    if (boundary === "rename") vi.spyOn(privatePaths, "replacePrivateFile").mockImplementationOnce((source, destination) => {
      replace(source, destination);
      throw new Error("synthetic-upgrade-interruption");
    });
    else vi.spyOn(privatePaths, "fsyncPath").mockImplementation(path => {
      flush(path);
      if (path === (boundary === "control flush" ? control : data)) throw new Error("synthetic-upgrade-interruption");
    });
    const input = { operation, assertPublishersClosed: () => {} };
    assert.throws(() => upgradeShutdownMarkers(input), /synthetic-upgrade-interruption/u);
    assert.equal(readFileSync(target, "utf8"), bytes);
    assert.equal(existsSync(pending), false);
    assert.equal(existsSync(join(data, "stop-incomplete")), true);
    vi.restoreAllMocks();
    upgradeShutdownMarkers(input);
    assert.equal(readFileSync(target, "utf8"), bytes);
    assert.equal(openShutdownMarkers(workspace).consumeStop(), true);
    upgradeShutdownMarkers(input);
    assert.deepEqual(openShutdownMarkers(workspace).readPending(), JSON.parse(bytes));
  });
});

it.each([
  ["rename", false], ["control flush", false], ["data flush", false],
  ["rename", true], ["control flush", true], ["data flush", true],
] as const)("retains stop evidence interrupted at %s with earlier pending move=%s", async (boundary, withPending) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-stop-interruption-")));
  let lifetime = await RuntimeLifetimeLock.acquire(0);
  const port = lifetime.port;
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  admission.release();
  let operation = lifetime.beginOfflineMaintenance(workspace);
  const data = join(workspace, ".tracker", "data");
  const control = join(workspace, ".tracker", "control");
  const oldStop = join(data, "stop-incomplete");
  const stop = join(control, "stop-incomplete");
  const oldPending = join(data, "shutdown-backup.pending.json");
  const pending = join(control, "shutdown-backup.pending.json");
  const bytes = '{"people":["00000000-0000-4000-8000-000000000001"],"stopping":true}\n';
  const identity = (path: string) => {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return { dev, ino };
  };
  try {
    const retained = openShutdownMarkers(workspace);
    writeFileSync(oldStop, "", { mode: 0o600 });
    if (withPending) writeFileSync(oldPending, bytes, { mode: 0o600 });
    const stopIdentity = identity(oldStop);
    const pendingIdentity = withPending ? identity(oldPending) : undefined;
    const assertPending = () => {
      assert.equal(existsSync(oldPending), false);
      assert.equal(existsSync(pending), withPending);
      if (withPending) {
        assert.equal(readFileSync(pending, "utf8"), bytes);
        assert.deepEqual(identity(pending), pendingIdentity);
      }
    };
    const assertRefused = () => {
      assert.throws(() => openShutdownMarkers(workspace), /stopped-upgrade-required/u);
      assert.throws(() => retained.readPending(), /stopped-upgrade-required/u);
      assert.throws(() => retained.removePending(), /stopped-upgrade-required/u);
      assert.throws(() => retained.noteStop(), /stopped-upgrade-required/u);
      assert.throws(() => retained.consumeStop(), /stopped-upgrade-required/u);
      assert.throws(() => retained.writePending({ people: ["00000000-0000-4000-8000-000000000002"] }), /stopped-upgrade-required/u);
    };
    assertRefused();
    const moves: string[][] = [];
    const stopFlushes: string[] = [];
    const replace = privatePaths.replacePrivateFile;
    const flush = privatePaths.fsyncPath;
    let stopMoved = false;
    vi.spyOn(privatePaths, "replacePrivateFile").mockImplementation((source, destination) => {
      if (source === oldStop) {
        assert.equal(destination, stop);
        assert.equal(existsSync(stop), false);
        assertPending();
        assertRefused();
      }
      replace(source, destination);
      moves.push([source, destination]);
      if (source !== oldStop) return;
      stopMoved = true;
      if (boundary === "rename") throw new Error("synthetic-stop-interruption");
    });
    vi.spyOn(privatePaths, "fsyncPath").mockImplementation(path => {
      flush(path);
      if (!stopMoved) return;
      stopFlushes.push(path);
      assertPending();
      assert.equal(readFileSync(stop, "utf8"), "");
      assert.deepEqual(identity(stop), stopIdentity);
      if (path === (boundary === "control flush" ? control : data)) throw new Error("synthetic-stop-interruption");
    });
    let closureChecks = 0;
    const assertPublishersClosed = () => {
      operation.assertHeld();
      lifetime.assertHeld();
      closureChecks++;
    };
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed }), /synthetic-stop-interruption/u);
    assert.ok(closureChecks > 0);
    operation.assertHeld();
    lifetime.assertHeld();
    assert.equal(existsSync(oldStop), false);
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.deepEqual(identity(stop), stopIdentity);
    assertPending();
    assert.deepEqual(moves, withPending ? [[oldPending, pending], [oldStop, stop]] : [[oldStop, stop]]);
    assert.deepEqual(stopFlushes, boundary === "rename" ? [] : boundary === "control flush" ? [control] : [control, data]);
    vi.restoreAllMocks();
    const retryMove = vi.spyOn(privatePaths, "replacePrivateFile");
    for (const stage of [oldPending + ".stage", pending + ".stage"]) {
      writeFileSync(stage, bytes, { mode: 0o600 });
      assertRefused();
      assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed }), /stage-unresolved/u);
      assert.equal(readFileSync(stage, "utf8"), bytes);
      assertPending();
      assert.equal(readFileSync(stop, "utf8"), "");
      assert.deepEqual(identity(stop), stopIdentity);
      operation.assertHeld();
      lifetime.assertHeld();
      rmSync(stage);
    }
    writeFileSync(oldStop, "", { mode: 0o600 });
    const conflictIdentity = identity(oldStop);
    assertRefused();
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed }), /upgrade-conflict/u);
    assert.equal(readFileSync(oldStop, "utf8"), "");
    assert.deepEqual(identity(oldStop), conflictIdentity);
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.deepEqual(identity(stop), stopIdentity);
    assertPending();
    operation.assertHeld();
    lifetime.assertHeld();
    assert.equal(retryMove.mock.calls.length, 0);
    rmSync(oldStop);
    const released = operation;
    operation.release();
    await lifetime.close();
    lifetime = await RuntimeLifetimeLock.acquire(port);
    acquireEntrypointAdmission(workspace, "exclusive", lifetime).release();
    operation = lifetime.beginOfflineMaintenance(workspace);
    const beforeRetry = closureChecks;
    assert.throws(() => upgradeShutdownMarkers({ operation: released, assertPublishersClosed }), /offline-maintenance-unissued/u);
    assert.equal(closureChecks, beforeRetry);
    upgradeShutdownMarkers({ operation, assertPublishersClosed });
    upgradeShutdownMarkers({ operation, assertPublishersClosed });
    assert.ok(closureChecks > beforeRetry);
    assert.equal(retryMove.mock.calls.length, 0);
    assertPending();
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.deepEqual(identity(stop), stopIdentity);
    const markers = openShutdownMarkers(workspace);
    assert.deepEqual(markers.readPending(), withPending ? JSON.parse(bytes) : undefined);
    assert.equal(shutdownBackupPendingBeforeLock(workspace), false);
    assert.equal(markers.noteStop(), false);
    assert.deepEqual(identity(stop), stopIdentity);
    assert.equal(markers.consumeStop(), true);
    assert.equal(markers.consumeStop(), false);
    assertPending();
  } finally {
    vi.restoreAllMocks();
    operation.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["both", "old stage", "current stage", "malformed", "extra field", "nonempty stop", "hard link", "directory"] as const)(
  "retains all evidence when stopped marker conversion refuses %s", async conflict => {
    await stoppedWorkspace(({ workspace, data, control, operation }) => {
      const source = join(data, "shutdown-backup.pending.json");
      const bytes = '{"people":["00000000-0000-4000-8000-000000000001"]}';
      writeFileSync(source, bytes, { mode: 0o600 });
      if (conflict === "both") writeFileSync(join(control, "shutdown-backup.pending.json"), bytes, { mode: 0o600 });
      if (conflict === "old stage") writeFileSync(source + ".stage", bytes, { mode: 0o600 });
      if (conflict === "current stage") writeFileSync(join(control, "shutdown-backup.pending.json.stage"), bytes, { mode: 0o600 });
      if (conflict === "malformed") writeFileSync(source, "{", { mode: 0o600 });
      if (conflict === "extra field") writeFileSync(source, bytes.slice(0, -1) + ',"other":true}', { mode: 0o600 });
      if (conflict === "nonempty stop") writeFileSync(join(data, "stop-incomplete"), "foreign", { mode: 0o600 });
      if (conflict === "hard link") linkSync(source, join(data, "retained-link"));
      if (conflict === "directory") mkdirSync(join(data, "stop-incomplete"), { mode: 0o700 });
      const original = readFileSync(source, "utf8");
      const before = readdirSync(control).sort();
      assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed: () => {} }));
      assert.equal(readFileSync(source, "utf8"), original);
      assert.deepEqual(readdirSync(control).sort(), before);
      assert.throws(() => openShutdownMarkers(workspace), /stopped-upgrade-required/u);
    });
  },
);

it("refuses substituted pending bytes before publishing or consuming the stage", async () => {
  await stoppedWorkspace(({ workspace, control }) => {
    const markers = openShutdownMarkers(workspace);
    const write = privatePaths.writePrivateStage;
    vi.spyOn(privatePaths, "writePrivateStage").mockImplementationOnce((path) => {
      write(path, Buffer.from('{"people":["00000000-0000-4000-8000-000000000002"]}'));
    });
    assert.throws(() => markers.writePending({ people: ["00000000-0000-4000-8000-000000000001"] }), /stage-changed/u);
    assert.equal(existsSync(join(control, "shutdown-backup.pending.json")), false);
    assert.equal(existsSync(join(control, "shutdown-backup.pending.json.stage")), true);
  });
});

it("refuses a replaced private control parent retained by an open marker store", async () => {
  await stoppedWorkspace(({ workspace, control }) => {
    const markers = openShutdownMarkers(workspace);
    renameSync(control, control + ".retained");
    mkdirSync(control, { mode: 0o700 });
    assert.throws(() => markers.noteStop(), /ancestor identity changed/u);
    assert.deepEqual(readdirSync(control), []);
  });
});

it("preserves pending debt while the flat start-clean owner still has its intent", async () => {
  await stoppedWorkspace(({ workspace, data, control, operation }) => {
    const source = join(data, "shutdown-backup.pending.json");
    const bytes = '{"people":["00000000-0000-4000-8000-000000000001"]}';
    writeFileSync(source, bytes, { mode: 0o600 });
    writeFileSync(join(control, "flat-start-clean.json"), "{}", { mode: 0o600 });
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed: () => {} }), /layout-unfinished/u);
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(existsSync(join(control, "shutdown-backup.pending.json")), false);
  });
});

it.each([true, undefined] as const)("moves exact predecessor bytes and stop evidence with stopping=%s under stopped custody", async stopping => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-upgrade-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  admission.release();
  const operation = lifetime.beginOfflineMaintenance(workspace);
  const data = join(workspace, ".tracker", "data");
  const control = join(workspace, ".tracker", "control");
  const bytes = JSON.stringify({ people: ["00000000-0000-4000-8000-000000000001"], stopping });
  writeFileSync(join(data, "shutdown-backup.pending.json"), bytes, { mode: 0o600 });
  writeFileSync(join(data, "stop-incomplete"), "", { mode: 0o600 });
  let publishersClosed = false;
  const assertPublishersClosed = () => { assert.ok(publishersClosed, "both predecessor publishers must have exited"); };
  try {
    assert.equal(shutdownBackupPendingBeforeLock(workspace), stopping === undefined);
    assert.throws(() => openShutdownMarkers(workspace), /stopped-upgrade-required/u);
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed }), /both predecessor publishers/u);
    assert.equal(readFileSync(join(data, "shutdown-backup.pending.json"), "utf8"), bytes);
    publishersClosed = true;
    upgradeShutdownMarkers({ operation, assertPublishersClosed });
    upgradeShutdownMarkers({ operation, assertPublishersClosed });
    assert.equal(readFileSync(join(control, "shutdown-backup.pending.json"), "utf8"), bytes);
    assert.equal(existsSync(join(data, "shutdown-backup.pending.json")), false);
    assert.equal(existsSync(join(data, "stop-incomplete")), false);
    assert.equal(shutdownBackupPendingBeforeLock(workspace), stopping === undefined);
    assert.deepEqual(openShutdownMarkers(workspace).readPending(), JSON.parse(bytes));
    assert.equal(openShutdownMarkers(workspace).consumeStop(), true);
    operation.release();
    assert.throws(() => upgradeShutdownMarkers({ operation, assertPublishersClosed }), /offline-maintenance-unissued/u);
  } finally {
    operation.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
