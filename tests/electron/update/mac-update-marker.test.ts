import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { macUpdateMarkerPath, macUpdateStartup, MAC_UPDATE_INSTALL_WINDOW_MS } from "../../../electron/update/mac-update-marker.js";
import { machineMonotonicMs, systemClock } from "../../../src/rules/time/clock.js";

let userData: string;
const token = randomUUID();

beforeEach(async () => { userData = await mkdtemp(join(tmpdir(), "relay-mac-marker-")); });
afterEach(async () => { await rm(userData, { recursive: true, force: true }); });

async function mark(overrides: { helperPid?: number; startedAt?: number; monotonicStart?: number } = {}) {
  const record = { token, helperPid: process.pid, startedAt: systemClock.nowMs(), monotonicStart: machineMonotonicMs(), ...overrides };
  await writeFile(macUpdateMarkerPath(userData), JSON.stringify(record));
}

async function expectRecovery(readinessAddress?: string) {
  expect(macUpdateStartup(userData, readinessAddress)).toBe("interrupted");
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

it.each([
  { scenario: "the helper was killed", kill: true },
  { scenario: "the helper exited with a MacUpdateTrialStillRunning leftover", kill: false },
])("recovers when $scenario", async ({ kill }) => {
  const child = spawn(process.execPath, ["-e", kill ? "setTimeout(() => {}, 10000)" : "process.exit(1)"]);
  if (child.pid === undefined) throw new Error("Could not start the fixture updater helper.");
  const exited = once(child, "exit");
  await mark({ helperPid: child.pid });
  if (kill) child.kill("SIGKILL");
  await exited;
  await expectRecovery(`1234:${token}`);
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
