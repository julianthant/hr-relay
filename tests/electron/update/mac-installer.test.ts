import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMacUpdate, macBundleIdentity, MacUpdateTrialStillRunning, runMacInstaller } from "../../../electron/update/mac-installer.js";
import { macUpdateMarkerPath, writeMacUpdateMarker } from "../../../electron/update/mac-update-marker.js";
import { macBundleExecutable } from "../../../electron/update/mac-release.js";

vi.mock("node:timers/promises", { spy: true });

let root: string;
let installedBundle: string;
let directory: string;

async function installerHandoff() {
  const exitedParent = spawn(process.execPath, ["-e", ""]);
  const parentPid = exitedParent.pid;
  if (parentPid === undefined) throw new Error("Could not start the installer fixture parent.");
  await once(exitedParent, "exit");
  const token = randomUUID();
  const update = { installedBundle, directory, version: "2.0.0" };
  await writeMacUpdateMarker(root, { token, helperPid: process.pid, update });
  return { update, userData: root, parentPid, installedIdentity: await macBundleIdentity(installedBundle), args: [], token };
}

async function writeExecutable(bundle: string, script: string): Promise<void> {
  const executable = macBundleExecutable(bundle);
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "relay-mac-install-")));
  installedBundle = join(root, "My Relay.app");
  directory = join(root, ".relay-update-fixture");
  const candidate = join(directory, "Relay.app");
  await mkdir(installedBundle);
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  await writeFile(join(installedBundle, "version"), "old");
  await writeFile(join(candidate, "version"), "new");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("keeps the previous bundle until the new app reports ready", async () => {
  const launch = vi.fn(async () => {
    expect(await readFile(join(installedBundle, "version"), "utf8")).toBe("new");
    expect(await readFile(join(directory, "previous.app", "version"), "utf8")).toBe("old");
  });
  const relaunchPrevious = vi.fn();
  await expect(installMacUpdate({ installedBundle, directory, version: "2.0.0" }, { launch, relaunchPrevious })).resolves.toEqual({ state: "installed" });
  expect(launch).toHaveBeenCalledTimes(1);
  expect(relaunchPrevious).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(["My Relay.app"]);
});

it("restores and relaunches the previous bundle when the new app fails to start", async () => {
  const failure = new Error("New Relay did not report ready.");
  const launch = vi.fn().mockRejectedValue(failure);
  const relaunchPrevious = vi.fn(async () => {
    expect(await readFile(join(installedBundle, "version"), "utf8")).toBe("old");
  });
  await expect(installMacUpdate({ installedBundle, directory, version: "2.0.0" }, { launch, relaunchPrevious })).resolves.toEqual({ state: "restored", failure });
  expect(relaunchPrevious).toHaveBeenCalledTimes(1);
  expect(await readdir(root)).toEqual(["My Relay.app"]);
});

it("leaves both bundles intact when the replacement has not stopped", async () => {
  const failure = new MacUpdateTrialStillRunning("The replacement is still running.");
  const launch = vi.fn().mockRejectedValue(failure);
  const relaunchPrevious = vi.fn();

  await expect(installMacUpdate({ installedBundle, directory, version: "2.0.0" }, { launch, relaunchPrevious })).rejects.toBe(failure);
  expect(relaunchPrevious).not.toHaveBeenCalled();
  await expect(readFile(join(installedBundle, "version"), "utf8")).resolves.toBe("new");
  await expect(readFile(join(directory, "previous.app", "version"), "utf8")).resolves.toBe("old");
});

it("leaves the original app launchable when the stage vanishes before the swap", async () => {
  const plan = await installerHandoff();
  const marker = macUpdateMarkerPath(root);
  await rm(directory, { recursive: true });

  await expect(runMacInstaller(plan)).rejects.toThrow(/ENOENT/u);
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(installedBundle, "version"), "utf8")).resolves.toBe("old");
});

it("accepts a replacement that reports readiness after a ten-minute backup wait", async () => {
  await writeExecutable(installedBundle, "exit 0");
  await writeExecutable(join(directory, "Relay.app"), `exec node --input-type=module -e '
    const [port, token] = process.argv[1].split("=")[1].split(":");
    const response = await fetch("http://127.0.0.1:" + port + "/" + token + "/2.0.0/" + process.pid, { method: "POST" });
    if (response.status !== 204) process.exitCode = 1;
  ' -- "$1"`);
  const timeout = vi.mocked(delay).mockImplementation((ms, value) =>
    value === "timeout" && ms !== undefined && ms > 10 * 60_000 ? Promise.withResolvers<never>().promise : Promise.resolve(value));
  try {
    await runMacInstaller(await installerHandoff());
    expect(timeout).toHaveBeenCalledWith(12 * 60_000, "timeout", { ref: false });
    await expect(readFile(join(installedBundle, "version"), "utf8")).resolves.toBe("new");
    await expect(readFile(macUpdateMarkerPath(root))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { timeout.mockRestore(); }
});

it.each([
  { failure: "exits", executable: "exit 1", expires: false },
  { failure: "times out", executable: "exec sleep 600", expires: true },
])("restores the previous bundle when a replacement $failure without reporting readiness", async ({ executable, expires }) => {
  await writeExecutable(installedBundle, "exit 0");
  await writeExecutable(join(directory, "Relay.app"), executable);
  const timeout = vi.mocked(delay);
  if (expires) timeout.mockImplementationOnce(async (_ms, value) => value);
  try {
    await runMacInstaller(await installerHandoff());
    await expect(readFile(join(installedBundle, "version"), "utf8")).resolves.toBe("old");
    await expect(readFile(macUpdateMarkerPath(root))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { timeout.mockRestore(); }
});
