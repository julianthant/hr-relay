import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { prepareApplicationDataWorkspace } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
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
  // Stub the macOS process census so the real publication and lifetime paths run in Ubuntu CI.
  const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  onTestFinished(() => { census.mockRestore(); });
  return { source, target, sourceTracker, targetTracker, lifetime, installationId };
}

it("consumes the startup publication once on the original listener", async () => {
  const { source, target, lifetime } = await stoppedLayout();
  const transfer = vi.spyOn(lifetime, "transferFixedLayout");
  try {
    await prepareApplicationDataWorkspace(source, target, lifetime, hostFacts);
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
    await prepareApplicationDataWorkspace(source, target, lifetime, hostFacts);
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
    await assert.rejects(prepareApplicationDataWorkspace(source, target, lifetime, hostFacts), /fixture interrupted after fixed-layout data rename/u);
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
    await prepareApplicationDataWorkspace(source, target, restarted, hostFacts);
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
