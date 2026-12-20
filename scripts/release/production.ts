import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openProductionSession, productionOrigin as origin, quitIdleDashboard } from "./production-session.js";
import { prepareShutdownVerification } from "./production-backup.js";
import { SHUTDOWN_BACKUP_WAIT_MS } from "../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { hasPendingShutdownBackup } from "../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation, runtimeProfile } from "../../src/backend/app/config/runtime-isolation.js";
import type { TestDataCommandOutcome } from "../../src/backend/app/test-data/compose.js";
import { acquireRuntimeLifetimeLock, RuntimeAlreadyRunningError, type RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { backendBundle, GENERATION } from "../dev/relay-start.js";
import { remote, type PublishedReleaseTarget } from "./github.js";
import { probeProductionDashboard, probeProductionPersonLookup, ProductionSmokeError, type ProductionReleaseTarget } from "./production-smoke.js";

const { backendPort, lockPort } = rebuildRuntimeIsolation;
const pollMs = 1000;
const startupTimeoutMs = 60_000;
const shutdownTimeoutMs = 5_000;

function signalDashboardGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForDashboardGroupExit(pid: number): Promise<boolean> {
  const deadline = systemClock.monotonicMs() + shutdownTimeoutMs;
  while (signalDashboardGroup(pid, 0)) {
    if (systemClock.monotonicMs() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}

async function stopSpawnedDashboard(pid: number | undefined): Promise<void> {
  if (pid === undefined || !signalDashboardGroup(pid, "SIGTERM") || await waitForDashboardGroupExit(pid)) return;
  if (signalDashboardGroup(pid, "SIGKILL") && !(await waitForDashboardGroupExit(pid))) {
    throw new Error("The release dashboard process group did not exit.");
  }
}

function runsBundledBackend(pid: string, checkout: string): boolean {
  const command = execFileSync("ps", ["-ww", "-p", pid, "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const generation = command.split("/").findLast(part => GENERATION.test(part));
  return generation !== undefined && command.endsWith(` ${backendBundle(checkout).entry(generation)}`);
}

interface Control {
  checkout: string | undefined;
  lock: RuntimeLifetimeLock | undefined;
  report: (message: string) => void;
}

const git = (checkout: string, ...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const npm = (checkout: string, ...args: string[]) => execFileSync("npm", args, { cwd: checkout, stdio: "inherit" });

function cleanCheckout(checkout: string): void {
  try {
    if (realpathSync(checkout) !== checkout || git(checkout, "rev-parse", "--show-toplevel") !== checkout || git(checkout, "remote", "get-url", "origin") !== remote) {
      throw new Error("Expected a worktree with the canonical HR Relay origin.");
    }
  } catch (cause) {
    throw Object.assign(new Error(`Missing or invalid HR Relay production worktree at ${checkout}.`, { cause }), { name: "ProductionCheckoutError" });
  }
  if (git(checkout, "status", "--porcelain", "--untracked-files=all") !== "") {
    throw new Error("The production checkout has local changes. Preserve them before releasing.");
  }
}

async function close(control: Control) {
  await control.lock?.close();
  control.lock = undefined;
}

function prepareCheckout({ lock, checkout }: Control, { tag, commit }: ProductionReleaseTarget) {
  if (lock === undefined || checkout === undefined) throw new Error("Stopped dashboard custody is required before deployment.");
  lock.assertHeld();
  cleanCheckout(checkout);
  git(checkout, "fetch", "origin", "refs/heads/main:refs/remotes/origin/main", `refs/tags/${tag}:refs/tags/${tag}`);
  if (git(checkout, "rev-parse", `refs/tags/${tag}^{commit}`) !== commit) throw new Error("The fetched tag does not match the verified release commit.");
  git(checkout, "switch", "--detach", `refs/tags/${tag}`);
  npm(checkout, "ci");
  npm(checkout, "run", "web:build");
  npm(checkout, "run", "build:backend");
  return checkout;
}

async function hold(control: Control) {
  const workspace = applicationDataWorkspace();
  if (control.lock !== undefined && hasPendingShutdownBackup(workspace)) await close(control);
  let deadline = systemClock.monotonicMs() + startupTimeoutMs;
  let backupDeadline: number | undefined;
  while (control.lock === undefined) {
    const now = systemClock.monotonicMs();
    if (backupDeadline !== undefined && now >= backupDeadline) {
      throw new Error("Shutdown backup is unfinished. Keep production stopped for recovery.");
    }
    if (hasPendingShutdownBackup(workspace)) {
      backupDeadline ??= now + SHUTDOWN_BACKUP_WAIT_MS;
      await sleep(pollMs);
      deadline += systemClock.monotonicMs() - now;
      continue;
    }
    try { control.lock = await acquireRuntimeLifetimeLock(lockPort); }
    catch (error) {
      if (!(error instanceof RuntimeAlreadyRunningError)) throw error;
      if (hasPendingShutdownBackup(workspace)) continue;
      if (systemClock.monotonicMs() >= deadline) throw error;
      await sleep(pollMs);
      continue;
    }
    if (hasPendingShutdownBackup(workspace)) await close(control);
  }
  if (listener(control.checkout) !== undefined) throw new Error("The production dashboard still owns its HTTP listener.");
  return control.lock;
}

function listener(checkout: string | undefined) {
  const result = spawnSync("lsof", ["-nP", "-tiTCP:" + backendPort, "-sTCP:LISTEN"], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  if (result.status === 1 && result.stdout === "" && result.stderr === "") return undefined;
  const pids = new Set(result.stdout.trim().split("\n"));
  const pid = [...pids][0];
  if (result.status !== 0 || result.stderr !== "" || pids.size !== 1 || !/^\d+$/u.test(pid)) {
    throw new Error("Could not prove exclusive dashboard listener ownership.");
  }
  const cwd = execFileSync("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").at(-1);
  if (checkout === undefined || cwd !== `n${checkout}` || !runsBundledBackend(pid, checkout)) {
    throw new Error("The dashboard listener is not the production dashboard in the production checkout.");
  }
  return pid;
}

function spawnedListener(child: ChildProcess, checkout: string) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    throw new Error("The production dashboard exited during startup.");
  }
  const pid = listener(checkout);
  if (pid === undefined) return undefined;
  const group = execFileSync("ps", ["-p", pid, "-o", "pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (group !== String(child.pid)) throw new Error("The production dashboard listener belongs to another launch.");
  return pid;
}

interface Startup {
  child?: ChildProcess;
  session?: Awaited<ReturnType<typeof openProductionSession>>;
  shutdown?: Promise<void>;
}

function stop(startup: Startup) {
  return startup.shutdown ??= stopSpawnedDashboard(startup.child?.pid);
}

async function waitForReady(control: Control, startup: Startup, checkout: string) {
  const { report } = control;
  await close(control);
  const log = join(mkdtempSync(join(tmpdir(), "relay-release-")), "dashboard.log");
  report(`Starting the production dashboard. Startup log ${log}`);
  const fd = openSync(log, "wx", 0o600);
  let startupError: Error | undefined;
  try {
    startup.child = spawn(process.execPath, [join(checkout, "scripts", "dev", "relay-start.ts"), "serve"], { cwd: checkout, detached: true, stdio: ["ignore", fd, fd] });
    startup.child.once("error", error => { startupError = error; });
    startup.child.unref();
  } finally { closeSync(fd); }
  const deadline = systemClock.monotonicMs() + startupTimeoutMs;
  while (systemClock.monotonicMs() < deadline) {
    if (startupError !== undefined) throw startupError;
    const pid = spawnedListener(startup.child, checkout);
    if (pid !== undefined) {
      startup.session = await openProductionSession(() => assertListener(startup, checkout, pid));
      if (systemClock.monotonicMs() >= deadline) break;
      return { pid, proof: startup.session.proof };
    }
    await sleep(pollMs);
  }
  throw new Error("Production dashboard startup could not be confirmed within 60 seconds.");
}

function assertListener({ child }: Startup, checkout: string, pid: string) {
  if (child === undefined || spawnedListener(child, checkout) !== pid) throw new Error("The production dashboard listener changed during the smoke.");
}

type CheckSubject = (lock: RuntimeLifetimeLock, checkout: string) => Promise<TestDataCommandOutcome>;

async function recoverDeployment(control: Control, { previous, ...target }: PublishedReleaseTarget, startup: Startup, preflightStarted: boolean) {
  const { report } = control;
  await stop(startup);
  await hold(control);
  const main = `GitHub main remains at the new merge ${target.commit}.`;
  if (preflightStarted) {
    if (control.checkout === undefined || git(control.checkout, "rev-parse", "HEAD") !== target.commit) {
      throw new Error("The verified target checkout changed during forward recovery.");
    }
    report(`${main} The production checkout remains at ${target.tag}. The dashboard is stopped.`);
  } else if (previous === undefined) {
    report(`${main} No previous release tag was found. The dashboard is stopped.`);
  } else {
    prepareCheckout(control, previous);
    report(`${main} The production checkout is at ${previous.tag}. The dashboard is stopped.`);
  }
}

async function deployAndRestartDashboard(control: Control, { previous, ...target }: PublishedReleaseTarget,
  checkLookupSubject: CheckSubject, verifyTooling: (tree: string) => void) {
  const { report } = control;
  const startup: Startup = {};
  let preflightStarted = false;
  try {
    const checkout = prepareCheckout(control, target);
    if (target.tree !== target.approvedTree) throw new Error("Published release tree differs from the approved staging tree.");
    verifyTooling(target.tree);
    await probeProductionDashboard({
      checkout, origin, target, git: (...args) => git(checkout, ...args),
      stop: () => stop(startup),
      waitForReady: () => waitForReady(control, startup, checkout),
      assertListener: pid => assertListener(startup, checkout, pid),
      checkLookupSubject: () => {
        const { lock } = control;
        if (lock === undefined) throw new Error("Stopped dashboard custody is required before the test-data check.");
        preflightStarted = true;
        return checkLookupSubject(lock, checkout);
      },
    }, report);
    try {
      if (startup.session === undefined) throw new Error("Missing production session.");
      await startup.session.confirm();
      await probeProductionPersonLookup(startup.session.query);
      await startup.session.confirm();
      report("Production Person Lookup passed with zero write intents, write attempts, and confirmed operations.");
    } catch (error) {
      if (error instanceof ProductionSmokeError) throw error;
      throw new Error("Production release lookup failed.", { cause: error });
    }
  } catch (error) {
    if (preflightStarted) {
      report("Checkout rollback cannot undo storage conversion. Keep Relay stopped and recover forward with a compatible release. Do not start a login-era tag.");
    }
    try {
      await recoverDeployment(control, { ...target, ...(previous === undefined ? {} : { previous }) }, startup, preflightStarted);
    } catch (rollbackError) {
      const failure = error instanceof Error ? error.message : "The production release check failed.";
      throw new Error(`${failure} ${preflightStarted ? "Stopped forward recovery custody" : "Local rollback"} could not be confirmed.`, { cause: rollbackError });
    }
    throw error;
  }
  report("The production dashboard is ready.");
}

async function stopIdleDashboard(control: Control) {
  const { report } = control;
  if (process.platform !== "darwin") throw new Error("Production deployment is supported on the release Mac.");
  if (runtimeProfile !== "production") throw new Error("The release requires the production runtime profile.");
  control.checkout = join(realpathSync(homedir()), "Projects", "hr-relay-production");
  cleanCheckout(control.checkout);
  let verify: (() => Promise<void>) | undefined;
  try {
    const pid = listener(control.checkout);
    if (pid !== undefined) {
      verify = await quitIdleDashboard(() => {
        if (listener(control.checkout) !== pid) throw new Error("The dashboard listener changed.");
      }, report, prepareShutdownVerification);
    }
  } catch {
    throw new Error("Could not verify dashboard ownership, session or idle quit. Check for an interrupted quit before taking action. "
      + "If the older version is still running normally, resolve all unfinished runs and use its Quit command when idle. "
      + "Confirm shutdown and backup before retrying. Do not force quit.");
  }
  const lock = await hold(control);
  if (verify !== undefined) {
    try { await verify(); }
    catch (cause) { throw new Error("Could not verify the shutdown backup for this quit. Keep production stopped for recovery.", { cause }); }
  }
  lock.assertHeld();
}

export function productionRelease(report: (message: string) => void) {
  const control: Control = { checkout: undefined, lock: undefined, report };
  return {
    stopIdleDashboard: () => stopIdleDashboard(control),
    deployAndRestartDashboard: (target: PublishedReleaseTarget, check: CheckSubject, verifyTooling: (tree: string) => void) =>
      deployAndRestartDashboard(control, target, check, verifyTooling),
    close: () => close(control),
  };
}
