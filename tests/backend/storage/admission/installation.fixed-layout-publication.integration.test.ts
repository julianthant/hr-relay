import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { prepareApplicationDataWorkspace } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { fixedLayoutEntries, readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import * as processClosure from "../../../../src/backend/storage/maintenance/process-closure.js";
import { assertRuntimeLifetimeHeld, runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";

const hostFacts = { primaryDisplay: null };

async function stoppedLayout() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-layout-publication-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = mkdtempSync(join(root, "source-")), target = mkdtempSync(join(root, "target-"));
  const sourceTracker = join(source, ".tracker"), targetTracker = join(target, ".tracker");
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(source, "exclusive", lifetime);
  const installationId = machine.locator.installationId;
  machine.release();
  const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  onTestFinished(() => { census.mockRestore(); });
  return { source, target, sourceTracker, targetTracker, lifetime, installationId };
}

it("consumes the startup publication once on the original listener", async () => {
  const { source, target, lifetime } = await stoppedLayout();
  const transfer = vi.spyOn(lifetime, "transferFixedLayout");
  try {
    await prepareApplicationDataWorkspace(source, target, lifetime, { hostFacts });
    const [call] = transfer.mock.calls;
    assert.ok(call);
    assert.equal(transfer.mock.calls.length, 1);
    await assert.rejects(lifetime.transferFixedLayout(call[0]), /fixed-layout-publication-unissued/u);
    lifetime.assertWorkspace(target);
    await assertRuntimeLifetimeHeld(lifetime);
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
  } finally { transfer.mockRestore(); }
});

it("refuses a different live listener before consuming the startup publication", async () => {
  const { source, target, sourceTracker, targetTracker, lifetime } = await stoppedLayout();
  const foreign = await runtimeLifetimeLock();
  foreign.initializeWorkspace(source, () => {});
  const originalTransfer = lifetime.transferFixedLayout.bind(lifetime);
  const transfer = vi.spyOn(lifetime, "transferFixedLayout").mockImplementationOnce(async proof => {
    const sourceData = join(sourceTracker, "data");
    const original = statSync(sourceData);
    await assert.rejects(foreign.transferFixedLayout(proof), /fixed-layout-publication-unissued/u);
    foreign.assertWorkspace(source);
    const retained = statSync(sourceData);
    assert.deepEqual([retained.dev, retained.ino], [original.dev, original.ino]);
    assert.equal(existsSync(join(sourceTracker, "control")), true);
    assert.equal(existsSync(join(targetTracker, "data")), false);
    assert.equal(existsSync(join(targetTracker, "control")), false);
    assert.equal(readFixedLayoutIntent(target)?.phase, "moving");
    await originalTransfer(proof);
  });
  try {
    await prepareApplicationDataWorkspace(source, target, lifetime, { hostFacts });
    assert.equal(transfer.mock.calls.length, 1);
    lifetime.assertWorkspace(target);
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
  } finally { transfer.mockRestore(); }
});

it("recovers after the data rename and fences the former source against fresh admission", async () => {
  const { source, target, sourceTracker, targetTracker, lifetime, installationId } = await stoppedLayout();
  const sourceData = join(sourceTracker, "data"), targetData = join(targetTracker, "data");
  const original = statSync(sourceData), rename = fs.renameSync;
  const interrupt = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (from === sourceData && to === targetData) throw new Error("fixture interrupted after fixed-layout data rename");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareApplicationDataWorkspace(source, target, lifetime, { hostFacts }), /fixture interrupted after fixed-layout data rename/u);
  } finally { interrupt.mockRestore(); syncBuiltinESMExports(); }
  const pending = readFixedLayoutIntent(target);
  assert.ok(pending);
  assert.equal(pending.phase, "moving");
  assert.equal(existsSync(sourceData), false);
  assert.equal(existsSync(join(sourceTracker, "control")), true);
  assert.equal(existsSync(join(targetTracker, "control")), false);
  lifetime.assertWorkspace(source);
  await assertRuntimeLifetimeHeld(lifetime);
  await lifetime.close();

  const restarted = await RuntimeLifetimeLock.acquire(lifetime.port);
  try {
    await prepareApplicationDataWorkspace(source, target, restarted, { hostFacts });
    restarted.assertWorkspace(target);
    await assertRuntimeLifetimeHeld(restarted);
    const completed = readFixedLayoutIntent(target);
    assert.ok(completed);
    assert.equal(completed.phase, "complete");
    assert.equal(completed.operationId, pending.operationId);
    const retained = statSync(targetData);
    assert.deepEqual([retained.dev, retained.ino], [original.dev, original.ino]);
    const machine = acquireEntrypointAdmission(target, "exclusive", restarted);
    try { assert.equal(machine.locator.installationId, installationId); }
    finally { machine.release(); }
  } finally { await restarted.close(); }

  assert.equal(existsSync(join(sourceData, ".runtime-source-fence.json")), true);
  const formerSource = await runtimeLifetimeLock();
  assert.throws(() => acquireEntrypointAdmission(source, "exclusive", formerSource), /retained source fence without locator/u);
  assert.equal(existsSync(join(sourceTracker, "control", "installation.json")), false);
});

it.each(["locator", "premature", "out of order", "leftover", "unknown source", "replacement"])("binds only the next layout stage (%s)", async point => {
  const { source, target, sourceTracker, targetTracker, lifetime, installationId } = await stoppedLayout();
  const stateRoot = join(sourceTracker, "data"), control = join(targetTracker, "control");
  fs.writeFileSync(join(sourceTracker, "control", "locator.json"), JSON.stringify({
    schemaVersion: 2, installationId, generation: 0, stateRootGeneration: 0, artifactRootGeneration: 0, stateRoot, artifactRoot: join(stateRoot, "artifacts"),
  }));
  const rename = fs.renameSync;
  const interrupt = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (point === "premature" && from === stateRoot) throw new Error("pause layout");
    if (point === "out of order" && to === join(control, "installation.json")) throw new Error("pause layout");
    if (to === join(control, "locator.json") && point !== "replacement") {
      if (point === "unknown source") rename(from, to);
      if (point === "leftover") {
        rename(from, to);
        fs.writeFileSync(from, fs.readFileSync(to), { mode: 0o600 });
      }
      throw new Error("pause layout");
    }
    rename(from, to);
  });
  const sync = fs.fsyncSync;
  let exchanged = false;
  const swap = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    sync(fd);
    if (point !== "replacement" || exchanged || !existsSync(control)) return;
    const name = fs.readdirSync(control).find(entry => entry.endsWith(".stage"));
    if (!name || fs.fstatSync(fd).ino !== statSync(join(control, name)).ino) return;
    exchanged = true;
    rename(join(control, name), join(target, "saved"));
    fs.writeFileSync(join(control, name), fs.readFileSync(join(target, "saved")), { mode: 0o600 });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareApplicationDataWorkspace(source, target, lifetime, { hostFacts }), point === "replacement" ? /stage-changed/u : /pause layout/u);
  } finally {
    interrupt.mockRestore();
    swap.mockRestore();
    syncBuiltinESMExports();
  }
  const intent = readFixedLayoutIntent(target);
  assert.ok(intent && intent.phase === "moving");
  if (point === "replacement") {
    assert.equal(exchanged, true);
    assert.equal(existsSync(join(control, `.fixed-layout-${intent.operationId}.stage`)), true);
    return;
  }
  const locator = intent.bindings.find(binding => binding.role === "locator");
  assert.ok(locator);
  if (point === "unknown source") {
    const entries = intent.control.map(row => row.path === "locator.json" ? { ...row, digest: "0".repeat(64) } : row);
    fs.writeFileSync(join(targetTracker, "fixed-layout.json"), JSON.stringify({ ...intent, control: entries }) + "\n");
  }
  if (point === "premature") fs.writeFileSync(join(targetTracker, `.fixed-layout-${intent.operationId}-configuring.stage`),
    JSON.stringify({ ...intent, phase: "configuring" }) + "\n", { mode: 0o600 });
  if (point === "out of order") fs.writeFileSync(join(control, `.fixed-layout-${intent.operationId}.stage`), locator.content);
  await lifetime.close();
  const restarted = await runtimeLifetimeLock();
  const resume = () => prepareApplicationDataWorkspace(source, target, restarted, { hostFacts });
  if (point === "locator") {
    const stage = join(control, `.fixed-layout-${intent.operationId}.stage`);
    const original = statSync(stage);
    const fault = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (fs.fstatSync(fd).ino === original.ino) throw new Error("resume sync fault");
      sync(fd);
    });
    syncBuiltinESMExports();
    const evidence = () => [sourceTracker, targetTracker].map(root => fixedLayoutEntries(root));
    const before = evidence();
    try { await assert.rejects(resume(), /resume sync fault/u); }
    finally {
      fault.mockRestore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(evidence(), before);
    await assertRuntimeLifetimeHeld(restarted);
    await resume();
    const current = statSync(join(control, "locator.json"));
    assert.deepEqual([current.dev, current.ino], [original.dev, original.ino]);
    assert.equal(readFixedLayoutIntent(target)?.phase, "complete");
    assert.equal(fs.readFileSync(join(control, "locator.json"), "utf8"), locator.content);
  } else {
    const evidence = () => [sourceTracker, targetTracker].map(root => fixedLayoutEntries(root));
    const before = evidence();
    await assert.rejects(resume());
    assert.deepEqual(evidence(), before);
  }
  await assertRuntimeLifetimeHeld(restarted);
});
