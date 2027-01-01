import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { isOfflineMaintenanceOperationActive, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { assertShutdownMarkersCurrent, openShutdownMarkers } from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { parseShutdownMarkerUpgrade, upgradeStoppedShutdownMarkers } from "../../../../src/backend/app/bootstrap/startup-maintenance.js";
import { runSecureEnvironmentBootstrap } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";

it.each([
  ["--shutdown-markers"],
  ["--shutdown-markers", "--confirm-backend-stopped"],
  ["--confirm-backend-and-launchers-stopped"],
].map(flags => ({ flags })))("refuses stopped marker dispatch with missing or wrong attestation $flags before acquiring custody", async ({ flags }) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-dispatch-refusal-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
  const stop = join(workspace, ".tracker", "data", "stop-incomplete");
  const bytes = '{"people":["00000000-0000-4000-8000-000000000001"],"stopping":true}\n';
  writeFileSync(source, bytes, { mode: 0o600 });
  writeFileSync(stop, "", { mode: 0o600 });
  const acquire = vi.fn(async () => lifetime);
  const runCli = vi.fn(async () => undefined);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "storage", "upgrade", ...flags], {
      acquireLifetimeLock: acquire, runCli,
    }), /shutdown-marker-upgrade-arguments/u);
    assert.equal(acquire.mock.calls.length, 0);
    assert.equal(runCli.mock.calls.length, 0);
    lifetime.assertHeld();
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(readFileSync(stop, "utf8"), "");
    assert.equal(existsSync(join(workspace, ".tracker", "control", "shutdown-backup.pending.json")), false);
    assert.equal(existsSync(join(workspace, ".tracker", "control", "stop-incomplete")), false);
  } finally {
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each([
  ["upgrade", "--shutdown-markers"],
  ["upgrade", "--shutdown-markers", "--confirm-backend-and-launchers-stopped", "--plan"],
  ["upgrade", "--shutdown-markers", "--confirm-backend-and-launchers-stopped", "--shutdown-markers"],
  ["doctor", "--shutdown-markers", "--confirm-backend-and-launchers-stopped"],
  ["upgrade", "--confirm-backend-and-launchers-stopped"],
].map(args => ({ args })))("refuses incomplete or ambiguous stopped marker confirmation $args before maintenance", ({ args }) => {
  assert.throws(() => parseShutdownMarkerUpgrade(["cli", "storage", ...args]), /shutdown-marker-upgrade-arguments/u);
});

it("recognizes only the explicit stopped backend and launcher confirmation", () => {
  assert.equal(parseShutdownMarkerUpgrade(["cli", "storage", "upgrade", "--shutdown-markers", "--confirm-backend-and-launchers-stopped"]), true);
  assert.equal(parseShutdownMarkerUpgrade(["cli", "dashboard"]), false);
  assert.equal(parseShutdownMarkerUpgrade(["cli", "storage", "upgrade", "--machine-control"]), false);
});

it.each([true, undefined] as const)("requires explicit stopped confirmation and fresh admissions for predecessor stopping=%s", async stopping => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-command-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const source = join(workspace, ".tracker", "data", "shutdown-backup.pending.json");
  const target = join(workspace, ".tracker", "control", "shutdown-backup.pending.json");
  const bytes = JSON.stringify({ people: ["00000000-0000-4000-8000-000000000001"], stopping }) + "\n";
  writeFileSync(source, bytes, { mode: 0o600 });
  writeFileSync(join(workspace, ".tracker", "data", "stop-incomplete"), "", { mode: 0o600 });
  try {
    assert.throws(() => assertShutdownMarkersCurrent(workspace), /Stop the backend and every launcher/u);
    assert.throws(() => upgradeStoppedShutdownMarkers(workspace, lifetime, false), /publishers-unconfirmed/u);
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(existsSync(target), false);
    upgradeStoppedShutdownMarkers(workspace, lifetime, true);
    assert.equal(readFileSync(target, "utf8"), bytes);
    assert.equal(existsSync(source), false);
    assertShutdownMarkersCurrent(workspace);
    const current = acquireEntrypointAdmission(workspace, "shared", lifetime);
    try {
      assert.deepEqual(openShutdownMarkers(workspace).readPending(), JSON.parse(bytes));
      assert.equal(openShutdownMarkers(workspace).consumeStop(), true);
      current.assertLive();
    } finally { current.release(); }
    upgradeStoppedShutdownMarkers(workspace, lifetime, true);
    assert.equal(readFileSync(target, "utf8"), bytes);
  } finally {
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("leaves a fresh workspace untouched by the ordinary predecessor check", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-fresh-")));
  try {
    assertShutdownMarkersCurrent(workspace);
    assert.equal(existsSync(join(workspace, ".tracker")), false);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

it("refuses mixed flat authority and predecessor debt before stopped preparation can erase it", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-flat-debt-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const data = join(workspace, ".tracker", "data");
  const source = join(data, "shutdown-backup.pending.json");
  const bytes = '{"people":["00000000-0000-4000-8000-000000000001"]}';
  writeFileSync(source, bytes, { mode: 0o600 });
  writeFileSync(join(data, "state.db"), "synthetic flat authority", { mode: 0o600 });
  try {
    const { upgradeShutdownMarkerCommand } = await import("../../../../src/backend/app/bootstrap/startup-maintenance.js");
    await assert.rejects(upgradeShutdownMarkerCommand(workspace, lifetime, true), /shutdown-marker-flat-debt-retained/u);
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(readFileSync(join(data, "state.db"), "utf8"), "synthetic flat authority");
  } finally {
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("retains the stopped operation and lifetime when marker publication cannot prove native closure", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-closure-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const initial = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  initial.release();
  const source = join(workspace, ".tracker", "data", "stop-incomplete");
  writeFileSync(source, "", { mode: 0o600 });
  const begin = lifetime.beginOfflineMaintenance.bind(lifetime);
  let operation: ReturnType<typeof begin> | undefined;
  vi.spyOn(lifetime, "beginOfflineMaintenance").mockImplementation(root => {
    operation = begin(root);
    return operation;
  });
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic descriptor close")]);
  const recovery = createBrowserSourceRecovery();
  recovery.retain(failure);
  const flush = privatePaths.fsyncPath;
  vi.spyOn(privatePaths, "fsyncPath").mockImplementation(path => {
    if (!existsSync(source)) throw failure;
    flush(path);
  });
  try {
    assert.throws(() => upgradeStoppedShutdownMarkers(workspace, lifetime, true), hasUnprovedSourceClosure);
    assert.ok(operation);
    assert.equal(isOfflineMaintenanceOperationActive(operation), true);
    await assert.rejects(lifetime.close(), hasUnprovedSourceClosure);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(join(workspace, ".tracker", "control", "stop-incomplete")), true);
  } finally {
    vi.restoreAllMocks();
    await recovery.prove(async () => {
      operation?.release();
      await lifetime.close();
    });
    rmSync(workspace, { recursive: true, force: true });
  }
});
