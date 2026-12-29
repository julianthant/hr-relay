import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { addPendingShutdownBackup, hasPendingShutdownBackup, readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { noteWorkspaceStop, reportWorkspaceStop } from "../../../../src/backend/app/bootstrap/workspace-stop.js";

it("keeps live root custody valid while ordinary shutdown publishers use only control", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-consumers-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const control = join(workspace, ".tracker", "control");
  const data = join(workspace, ".tracker", "data");
  const people = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const notices: string[] = [];
  try {
    writePendingShutdownBackup(workspace, [people[0]], true);
    assert.equal(hasPendingShutdownBackup(workspace), false);
    addPendingShutdownBackup(workspace, [people[1]]);
    assert.equal(hasPendingShutdownBackup(workspace), true);
    assert.deepEqual([...readPendingShutdownBackup(workspace) ?? []], people);
    assert.deepEqual(JSON.parse(readFileSync(join(control, "shutdown-backup.pending.json"), "utf8")), { people });
    const clear = noteWorkspaceStop(workspace, message => notices.push(message));
    assert.equal(typeof clear, "function");
    assert.equal(noteWorkspaceStop(workspace, message => notices.push(message)), undefined);
    assert.equal(existsSync(join(data, "stop-incomplete")), false);
    assert.equal(existsSync(join(data, "shutdown-backup.pending.json")), false);
    admission.assertLive();
    clear?.();
    assert.equal(existsSync(join(control, "stop-incomplete")), false);
    noteWorkspaceStop(workspace, message => notices.push(message));
    reportWorkspaceStop(workspace, message => notices.push(message));
    reportWorkspaceStop(workspace, message => notices.push(message));
    assert.deepEqual(notices, ["The last stop did not finish."]);
    removePendingShutdownBackup(workspace);
    assert.equal(readPendingShutdownBackup(workspace), undefined);
    admission.assertLive();
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(["shutdown-backup.pending.json", "stop-incomplete"])("refuses ordinary debt access without consuming predecessor %s", async name => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-predecessor-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const source = join(workspace, ".tracker", "data", name);
  const bytes = name === "stop-incomplete" ? "" : '{"people":["00000000-0000-4000-8000-000000000001"]}';
  try {
    writeFileSync(source, bytes, { mode: 0o600 });
    assert.throws(() => readPendingShutdownBackup(workspace), /stopped-upgrade-required/u);
    assert.throws(() => writePendingShutdownBackup(workspace, ["00000000-0000-4000-8000-000000000002"]), /stopped-upgrade-required/u);
    assert.throws(() => removePendingShutdownBackup(workspace), /stopped-upgrade-required/u);
    assert.equal(readFileSync(source, "utf8"), bytes);
    assert.equal(existsSync(join(workspace, ".tracker", "control", name)), false);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("retains a malformed current stop marker and refuses startup reporting", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "shutdown-stop-invalid-")));
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  const stop = join(workspace, ".tracker", "control", "stop-incomplete");
  writeFileSync(stop, "invalid", { mode: 0o600 });
  const notices: string[] = [];
  try {
    assert.throws(() => reportWorkspaceStop(workspace, message => notices.push(message)), /stop-invalid/u);
    assert.equal(readFileSync(stop, "utf8"), "invalid");
    assert.deepEqual(notices, ["Relay could not check the last stop."]);
  } finally {
    admission.release();
    await lifetime.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
