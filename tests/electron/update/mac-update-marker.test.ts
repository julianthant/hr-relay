import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { macBundleExecutable } from "../../../electron/update/mac-release.js";
import { macUpdateMarkerPath, macUpdateStartup, MAC_UPDATE_INSTALL_WINDOW_MS, requireMacUpdateMarker } from "../../../electron/update/mac-update-marker.js";
import { machineMonotonicMs, systemClock } from "../../../src/rules/time/clock.js";

let userData: string;
let installedBundle: string;
let directory: string;
const token = randomUUID();

beforeEach(async () => {
  userData = await realpath(await mkdtemp(join(tmpdir(), "relay-mac-marker-")));
  installedBundle = join(userData, "Relay.app");
  directory = join(userData, ".relay-update-ABC123");
  await mkdir(join(installedBundle, "Contents", "MacOS"), { recursive: true });
  await writeFile(macBundleExecutable(installedBundle), "running Relay");
});
afterEach(async () => { await rm(userData, { recursive: true, force: true }); });

async function mark(overrides: { helperPid?: number; startedAt?: number; monotonicStart?: number } = {}) {
  const record = { token, helperPid: process.pid, startedAt: systemClock.nowMs(), monotonicStart: machineMonotonicMs(),
    update: { installedBundle, directory, version: "2.0.0" }, ...overrides };
  await writeFile(macUpdateMarkerPath(userData), JSON.stringify(record));
}

async function expectRecovery(readinessAddress?: string) {
  expect(macUpdateStartup(userData, readinessAddress, macBundleExecutable(installedBundle))).toBe("interrupted");
  await expect(readFile(macUpdateMarkerPath(userData))).rejects.toMatchObject({ code: "ENOENT" });
  expect(macUpdateStartup(userData)).toBe("normal");
}

it("admits only the trial holding the live install token", async () => {
  expect(macUpdateStartup(userData)).toBe("normal");
  await mark();
  expect(macUpdateStartup(userData)).toBe("blocked");
  expect(macUpdateStartup(userData, `1234:${randomUUID()}`)).toBe("blocked");
  expect(macUpdateStartup(userData, `1234:${token}`)).toBe("trial");
  expect(await readFile(macUpdateMarkerPath(userData), "utf8")).toContain(token);
});

it("covers 18.5 minutes of install ownership and refuses the marker at 20 minutes", async () => {
  const readinessAddress = `1234:${token}`;
  await mark({ startedAt: systemClock.nowMs() - (18 * 60_000 + 30_000) });
  expect(macUpdateStartup(userData)).toBe("blocked");
  expect(macUpdateStartup(userData, readinessAddress)).toBe("trial");
  expect(() => requireMacUpdateMarker(userData, token)).not.toThrow();
  expect(await readFile(macUpdateMarkerPath(userData), "utf8")).toContain(token);

  await mark({ startedAt: systemClock.nowMs() - 20 * 60_000 });
  expect(() => requireMacUpdateMarker(userData, token)).toThrow("The Mac installer handoff is not current.");
  await expectRecovery(readinessAddress);
});

it.each([
  { scenario: "the helper was killed", kill: true },
  { scenario: "the helper exited with a MacUpdateTrialStillRunning leftover", kill: false },
])("recovers when $scenario", async ({ kill }) => {
  await mkdir(directory, { mode: 0o700 });
  const backup = join(directory, "previous.app");
  await mkdir(backup);
  await writeFile(join(backup, "version"), "previous Relay");
  const unrelatedStage = join(userData, ".relay-update-DEF456");
  await mkdir(unrelatedStage, { mode: 0o700 });

  const child = spawn(process.execPath, ["-e", kill ? "setTimeout(() => {}, 10000)" : "process.exit(1)"]);
  if (child.pid === undefined) throw new Error("Could not start the fixture updater helper.");
  const exited = once(child, "exit");
  await mark({ helperPid: child.pid });
  if (kill) child.kill("SIGKILL");
  await exited;
  await expectRecovery(`1234:${token}`);
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(macBundleExecutable(installedBundle), "utf8")).resolves.toBe("running Relay");
  expect((await stat(unrelatedStage)).isDirectory()).toBe(true);
});

it("preserves the running app when the recorded stage is a symlink to it", async () => {
  await symlink(installedBundle, directory, "dir");
  await mark({ startedAt: systemClock.nowMs() - MAC_UPDATE_INSTALL_WINDOW_MS });

  await expectRecovery();
  await expect(readFile(macBundleExecutable(directory), "utf8")).resolves.toBe("running Relay");
});

it("preserves stages when an older marker has no recorded path", async () => {
  await mkdir(directory, { mode: 0o700 });
  await writeFile(macUpdateMarkerPath(userData), JSON.stringify({ token, helperPid: process.pid,
    startedAt: systemClock.nowMs(), monotonicStart: machineMonotonicMs() }));

  await expectRecovery();
  expect((await stat(directory)).isDirectory()).toBe(true);
});

it("continues startup and logs the error when removing the interrupted stage fails", async () => {
  await mkdir(directory, { mode: 0o700 });
  await mark({ startedAt: systemClock.nowMs() - MAC_UPDATE_INSTALL_WINDOW_MS });
  const remove = fs.rmSync;
  const removal = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (path === directory) throw Object.assign(new Error("EBUSY: update stage is busy"), { code: "EBUSY" });
    remove(path, options);
  });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  syncBuiltinESMExports();
  try {
    await expectRecovery();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("EBUSY: update stage is busy"));
    expect((await stat(directory)).isDirectory()).toBe(true);
  } finally {
    stderr.mockRestore();
    removal.mockRestore();
    syncBuiltinESMExports();
  }
});

it("removes a dead helper's stage holding app.asar with ASAR archives read as files", async () => {
  const resources = join(directory, "previous.app", "Contents", "Resources");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(resources, { recursive: true });
  await writeFile(join(resources, "app.asar"), "archive");
  const child = spawn(process.execPath, ["-e", "process.exit(1)"]);
  if (child.pid === undefined) throw new Error("Could not start the fixture updater helper.");
  await once(child, "exit");
  await mark({ helperPid: child.pid });
  const remove = fs.rmSync;
  const removal = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (path === directory && process.noAsar !== true) {
      throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${resources}'`), { code: "ENOTEMPTY" });
    }
    remove(path, options);
  });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  syncBuiltinESMExports();
  try {
    await expectRecovery();
    expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("Mac update stage cleanup failed"));
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(process.noAsar).toBeUndefined();
  } finally {
    stderr.mockRestore();
    removal.mockRestore();
    syncBuiltinESMExports();
  }
});

it("recovers across a reboot even when the helper PID has been reused", async () => {
  await mark({ monotonicStart: machineMonotonicMs() + 60_000 });
  await expectRecovery();
});

it("recovers from an aged handoff even while the recorded PID exists", async () => {
  await mark({ startedAt: systemClock.nowMs() - MAC_UPDATE_INSTALL_WINDOW_MS });
  await expectRecovery();
});

it("recovers after the installer was interrupted while writing the marker", async () => {
  await writeFile(macUpdateMarkerPath(userData), "{");
  await expectRecovery();
});
