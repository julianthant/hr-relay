import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { composeStoppedControlCredentialInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

const read = (path: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));
const write = (path: string, value: unknown) => writeFileSync(path, canonicalJsonStringify(value), { mode: 0o600 });
const probe = (input: { signal: AbortSignal }) => ({ signal: input.signal, async probe() { assert.fail("an empty installation must not open Chromium"); } });

async function upgrade(workspace: string) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
    try {
      return await upgradeStoppedMachineControl(stopped, { plan: false, hostFacts: { primaryDisplay: null } },
        { clock: systemClock, composeInventory: composeStoppedControlCredentialInventory, createProbe: probe });
    } finally { stopped.release(); }
  } finally { await lifetime.close(); }
}

it.each([
  ["resumes a cold upgrade interrupted after staging browser roots and before advancing the receipt", "intact"],
  ["recreates an absent browser stage from the bound plan", "absent"],
  ["refuses altered bytes at the bound browser stage", "altered"],
  ["refuses insufficient receipt capacity before staging browser roots", "capacity"],
] as const)("%s", async (_description, stageState) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "control-upgrade-interrupted-stage-")));
  try {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    const machineRoot = await (async () => {
      try {
        const machine = RuntimeAdmission.issue.acquireMachine(workspace, "exclusive", lifetime);
        try { return join(machine.stateRoot, "machine"); } finally { machine.release(); }
      } finally { await lifetime.close(); }
    })();
    const controlRoot = join(workspace, ".tracker", "control"), control = join(controlRoot, "profile-registry.json");
    const registry = join(machineRoot, "profiles.json"), browsers = join(machineRoot, "browser-roots.json");
    const intent = join(controlRoot, "profile-control-upgrade.json"), archives = join(controlRoot, "profile-control-upgrades");
    const priorRegistry = { ...read(registry), schemaVersion: 3 };
    write(registry, priorRegistry);
    write(control, { ...read(control), schemaVersion: 5, digest: createHash("sha256").update(canonicalJsonStringify(priorRegistry)).digest("hex"), completedRestores: [] });
    write(join(machineRoot, "profile-registry-version.json"), { schemaVersion: 6 });
    fs.unlinkSync(browsers);
    for (const name of ["credential-keys", "duo-credentials"]) mkdirSync(join(machineRoot, name), { recursive: true, mode: 0o700 });
    const pepper = join(machineRoot, "profile-pepper");
    if (!existsSync(pepper)) writeFileSync(pepper, randomBytes(32), { mode: 0o600 });

    const rename = fs.renameSync, interruption = new Error("fixture stopped before advancing the receipt");
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (String(target) === intent && read(String(source)).phase === "backing-up") throw interruption;
      rename(source, target);
    });
    const byteLength = Buffer.byteLength.bind(Buffer);
    const capacity = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) => {
      if (stageState === "capacity" && typeof value === "string" && value.includes('"phase":"backing-up"')) {
        return 128 * 1024 * 1024 - 255;
      }
      return byteLength(value, encoding);
    });
    const writeStage = privatePaths.writePrivateStage;
    const stageWrite = vi.spyOn(privatePaths, "writePrivateStage").mockImplementation((path, bytes, mode) => {
      if (path.endsWith(".browser.stage")) {
        const pending = read(intent);
        assert.equal(pending.phase, "preparing");
        assert.equal(pending.browserStageDigest, createHash("sha256").update(bytes).digest("hex"));
      }
      writeStage(path, bytes, mode);
    });
    syncBuiltinESMExports();
    try {
      if (stageState === "capacity") {
        await assert.rejects(upgrade(workspace), /profile-control-upgrade-evidence-too-large/u);
        assert.equal(read(intent).browserStageDigest, undefined);
        assert.equal(stageWrite.mock.calls.some(([path]) => path.endsWith(".browser.stage")), false);
        assert.equal(existsSync(browsers), false);
        return;
      }
      await assert.rejects(upgrade(workspace), interruption);
      assert.ok(stageWrite.mock.calls.some(([path]) => path.endsWith(".browser.stage")));
    } finally {
      stageWrite.mockRestore();
      capacity.mockRestore();
      fault.mockRestore();
      syncBuiltinESMExports();
    }

    const receipt = read(intent), operationId = z.uuid().parse(receipt.operationId);
    assert.equal(receipt.phase, "preparing");
    assert.equal(existsSync(browsers), false);
    const stage = join(archives, `${operationId}.browser.stage`), stagedBytes = readFileSync(stage), stageInode = fs.lstatSync(stage).ino;
    if (stageState === "altered") {
      const altered = Buffer.concat([stagedBytes, Buffer.from(" ")]);
      writeFileSync(stage, altered);
      await assert.rejects(upgrade(workspace), { message: "runtime-control: profile-control-upgrade-browser-stage-changed" });
      assert.deepEqual(readFileSync(stage), altered);
      assert.deepEqual(read(intent), receipt);
      assert.equal(existsSync(browsers), false);
      return;
    }
    if (stageState === "absent") fs.unlinkSync(stage);
    assert.deepEqual(await upgrade(workspace), { state: "upgraded", runtimeAccess: "unchanged", profileCount: 0, receiptId: operationId });
    assert.deepEqual(readFileSync(browsers), stagedBytes);
    if (stageState === "intact") assert.equal(fs.lstatSync(browsers).ino, stageInode);
    assert.equal(existsSync(stage), false);
    assert.equal(existsSync(intent), false);
    assert.equal(read(join(archives, `${operationId}.receipt.json`)).operationId, operationId);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
