import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { isMacUpdateStage, macBundleExecutable, stagedMacBundle, type StagedMacUpdate } from "./mac-release.js";
import { clearMacUpdateMarker, requireMacUpdateMarker } from "./mac-update-marker.js";

const LOCALHOST = "127.0.0.1";
// The dashboard can wait ten minutes for a pending shutdown backup before starting.
const STARTUP_TIMEOUT_MS = 12 * 60_000;
const STOP_TIMEOUT_MS = 6 * 60_000;
export const UPDATE_READY_SWITCH = "relay-update-ready";
export const UPDATE_ROLLBACK_SWITCH = "relay-update-restored";

export const MacUpdateLaunchSchema = z.strictObject({
  update: z.strictObject({ installedBundle: z.string(), directory: z.string(), version: z.string().min(1) }),
  parentPid: z.int().positive(),
  installedIdentity: z.string().regex(/^\d+:\d+$/u),
  userData: z.string().refine(isAbsolute),
  args: z.array(z.string()).max(1),
  token: z.uuid(),
});
export type MacUpdateLaunch = z.infer<typeof MacUpdateLaunchSchema>;

export async function macBundleIdentity(bundle: string): Promise<string> {
  const info = await lstat(bundle, { bigint: true });
  if (!info.isDirectory()) throw new Error("The installed Relay path is no longer an app directory.");
  return `${info.dev}:${info.ino}`;
}

export class MacUpdateTrialStillRunning extends Error {}

export async function installMacUpdate(update: StagedMacUpdate, operations: {
  launch(): Promise<void>;
  relaunchPrevious(): Promise<void>;
}): Promise<{ state: "installed" } | { state: "restored"; failure: unknown }> {
  const { directory, installedBundle } = update;
  if (!isMacUpdateStage(update)) throw new Error("Unsafe Mac update staging directory.");
  const candidate = stagedMacBundle(directory);
  const backup = join(directory, "previous.app");
  let previousMoved = false;
  let candidateMoved = false;
  try {
    await rename(installedBundle, backup);
    previousMoved = true;
    await rename(candidate, installedBundle);
    candidateMoved = true;
    await operations.launch();
  } catch (failure) {
    if (failure instanceof MacUpdateTrialStillRunning) throw failure;
    try {
      if (candidateMoved) await rename(installedBundle, candidate);
      if (previousMoved) await rename(backup, installedBundle);
    } catch (restoreError) {
      throw new AggregateError([failure, restoreError], "Mac update rollback did not finish. Preserve the staging directory.", { cause: restoreError });
    }
    await operations.relaunchPrevious();
    await rm(directory, { recursive: true, force: true });
    return { state: "restored", failure };
  }
  await rm(directory, { recursive: true, force: true });
  return { state: "installed" };
}

function readyPath(token: string, version: string, pid: number | undefined): string {
  return `/${token}/${encodeURIComponent(version)}/${String(pid)}`;
}

export async function reportMacUpdateReady(address: string, version: string): Promise<void> {
  const [port, token, extra] = address.split(":");
  if (extra !== undefined || !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65_535 || !z.uuid().safeParse(token).success) {
    throw new Error("Invalid Mac update readiness address.");
  }
  const response = await fetch(`http://${LOCALHOST}:${port}${readyPath(token, version, process.pid)}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  if (response.status !== 204) throw new Error("The Mac installer did not accept Relay's readiness report.");
}

async function launchTrial(plan: MacUpdateLaunch): Promise<void> {
  const { promise: ready, resolve } = Promise.withResolvers<"ready">();
  let pid: number | undefined;
  const server = createServer((request, response) => {
    if (pid === undefined || request.method !== "POST" || request.url !== readyPath(plan.token, plan.update.version, pid)) {
      response.writeHead(404, { connection: "close" }).end();
      return;
    }
    response.writeHead(204, { connection: "close" }).end(() => { resolve("ready"); });
  });
  server.listen(0, LOCALHOST);
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The Mac readiness listener has no port.");
    const child = spawn(macBundleExecutable(plan.update.installedBundle), [...plan.args, `--${UPDATE_READY_SWITCH}=${address.port}:${plan.token}`], {
      cwd: "/", detached: true, stdio: "ignore",
    });
    pid = child.pid;
    const closed = new Promise<"closed">(resolve => {
      child.once("error", error => { process.stderr.write(`Mac update launch failed: ${error.message}\n`); });
      child.once("close", () => { resolve("closed"); });
    });
    const outcome = await Promise.race([ready, closed, delay(STARTUP_TIMEOUT_MS, "timeout", { ref: false })]);
    if (outcome === "ready") { child.unref(); return; }
    if (outcome === "timeout") {
      child.kill("SIGTERM");
      if (await Promise.race([closed, delay(STOP_TIMEOUT_MS, "timeout", { ref: false })]) === "timeout") {
        throw new MacUpdateTrialStillRunning("The replacement Relay did not stop. Preserve the app and its backup for recovery.");
      }
    }
    throw new Error("The replacement Relay did not report ready.");
  } finally {
    server.close();
  }
}

async function waitForAppExit(pid: number): Promise<void> {
  const limit = systemClock.monotonicMs() + 30_000;
  while (systemClock.monotonicMs() < limit) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
      throw error;
    }
    await delay(50);
  }
  throw new Error("The previous Relay is still open.");
}

export async function runMacInstaller(plan: MacUpdateLaunch): Promise<void> {
  const { userData, token } = plan;
  requireMacUpdateMarker(userData, token);
  try {
    await waitForAppExit(plan.parentPid);
    if (await macBundleIdentity(plan.update.installedBundle) !== plan.installedIdentity) {
      throw new Error("The installed Relay bundle changed before it could be updated.");
    }
    if (!isMacUpdateStage(plan.update)) throw new Error("Unsafe Mac update staging directory.");
    const stage = await lstat(plan.update.directory);
    if (!stage.isDirectory() || stage.uid !== process.getuid?.() || (stage.mode & 0o077) !== 0) {
      throw new Error("The Mac update stage is no longer private.");
    }
  } catch (error) {
    clearMacUpdateMarker(userData, token);
    throw error;
  }
  requireMacUpdateMarker(userData, token);
  const result = await installMacUpdate(plan.update, {
    launch: () => launchTrial(plan),
    relaunchPrevious: async () => {
      clearMacUpdateMarker(userData, token);
      const child = spawn(macBundleExecutable(plan.update.installedBundle), [...plan.args, `--${UPDATE_ROLLBACK_SWITCH}`], {
        cwd: "/", detached: true, stdio: "ignore",
      });
      await once(child, "spawn");
      child.unref();
    },
  });
  if (result.state === "installed") clearMacUpdateMarker(userData, token);
  else process.stderr.write(`Restored the previous Relay after startup failed: ${String(result.failure)}\n`);
}
