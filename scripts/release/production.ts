import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import type { Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { productionOrigin as origin, quitIdleDashboard } from "./production-session.js";
import { assertNoOutstandingShutdownQuit, ProductionQuitHoldError, verifyStoppedShutdown } from "./production-backup.js";
import { SHUTDOWN_BACKUP_WAIT_MS } from "../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { shutdownBackupDispositionBeforeLock, shutdownBackupPendingWithLock } from "../../src/backend/storage/maintenance/shutdown-markers.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation, runtimeProfile } from "../../src/backend/app/config/runtime-isolation.js";
import type { TestDataCommandOutcome } from "../../src/backend/app/test-data/compose.js";
import { acquireRuntimeLifetimeLock, RuntimeAlreadyRunningError, type RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { assertStoppedReleaseControl } from "../../src/backend/storage/admission/release-control.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { backendBundle, forkBoundBuild, GENERATION, publishedGeneration } from "../dev/relay-start.js";
import { productionListener, releaseLaunch } from "./production-launch.js";
import { acquireProductionLauncherLock, captureQuitProcesses } from "./production-processes.js";
import { remote, type PublishedReleaseTarget } from "./github.js";
import { probeProductionDashboard, probeProductionPersonLookup, ProductionSmokeError } from "./production-smoke.js";
import { cleanCheckoutTree, gitInCheckout } from "./tooling-tree.js";
const { lockPort } = rebuildRuntimeIsolation;
const pollMs = 1000, startupTimeoutMs = 60_000;
interface Control {
  checkout: string | undefined;
  lock: RuntimeLifetimeLock | undefined;
  launcherLock?: NonNullable<Awaited<ReturnType<typeof acquireProductionLauncherLock>>>;
  report: (message: string) => void;
}

const git = (checkout: string, ...args: string[]) => gitInCheckout(checkout, args);
const npm = (checkout: string, ...args: string[]) => execFileSync("npm", args, { cwd: checkout, stdio: "inherit" });
function cleanCheckout(checkout: string): string {
  try {
    if (realpathSync(checkout) !== checkout || git(checkout, "rev-parse", "--show-toplevel") !== checkout || git(checkout, "remote", "get-url", "origin") !== remote) {
      throw new Error("Expected a worktree with the canonical HR Relay origin.");
    }
  } catch (cause) {
    throw Object.assign(new Error(`Missing or invalid HR Relay production worktree at ${checkout}.`, { cause }), { name: "ProductionCheckoutError" });
  }
  const tree = cleanCheckoutTree(checkout, "production");
  if (!/^[0-9a-f]{40}$/u.test(tree)) throw new Error("Missing or invalid production checkout tree.");
  return tree;
}

function verifyTargetCheckout(checkout: string, target: PublishedReleaseTarget): void {
  if (target.tree !== target.approvedTree || cleanCheckout(checkout) !== target.tree || git(checkout, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD"
    || git(checkout, "rev-parse", "HEAD") !== target.commit
    || git(checkout, "rev-parse", `refs/tags/${target.tag}^{commit}`) !== target.commit) {
    throw new Error("Production checkout differs from the verified release target.");
  }
}
async function close(control: Control) {
  await control.lock?.close();
  control.lock = undefined;
}
async function closeLauncher(control: Control) {
  if (control.launcherLock === undefined) return;
  await control.launcherLock.close();
  delete control.launcherLock;
}

const buildFailed = "The release backend build failed under launcher custody.";
const custodyRequired = "Stopped dashboard custody is required before deployment.";
const builtGeneration = (message: unknown) => typeof message === "object" && message !== null && Object.keys(message).length === 2
  && "type" in message && message.type === "relay-built" && "generation" in message && typeof message.generation === "string"
  && GENERATION.test(message.generation) ? message.generation : undefined;

async function buildUnderLauncher(checkout: string, server: Server): Promise<void> {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error(buildFailed);
  const { outdir, entry } = backendBundle(checkout);
  const child = forkBoundBuild(checkout);
  let generation: string | undefined;
  let replies = 0;
  let cause: unknown;
  child.on("message", (message: unknown) => {
    replies++;
    generation = builtGeneration(message);
  });
  child.on("error", (error: Error) => { cause ??= error; });
  const completed = new Promise<boolean>(resolve => { child.once("close", (code, signal) => { resolve(code === 0 && signal === null); }); });
  try {
    child.send({ type: "relay-build-bound", lockPort: address.port, outdir }, server, error => {
      if (error !== null) {
        cause = error;
        child.kill();
      }
    });
  } catch (error) {
    cause = error;
    child.kill();
  }
  if (!await completed || cause !== undefined || replies !== 1 || generation === undefined
    || publishedGeneration(outdir) !== join(outdir, generation)
    || lstatSync(entry(generation), { throwIfNoEntry: false })?.isFile() !== true) throw new Error(buildFailed, { cause });
}
async function prepareCheckout({ lock, checkout, launcherLock }: Control, target: PublishedReleaseTarget) {
  const { tag, commit } = target;
  if (lock === undefined || checkout === undefined || launcherLock === undefined || !launcherLock.isHeld()) throw new Error(custodyRequired);
  lock.assertHeld();
  cleanCheckout(checkout);
  git(checkout, "fetch", "origin", "refs/heads/main:refs/remotes/origin/main", `refs/tags/${tag}:refs/tags/${tag}`);
  if (git(checkout, "rev-parse", "--verify", "refs/remotes/origin/main") !== commit) throw new Error("Fetched origin/main differs from the approved release commit.");
  if (git(checkout, "rev-parse", `refs/tags/${tag}^{commit}`) !== commit) throw new Error("The fetched tag does not match the verified release commit.");
  cleanCheckout(checkout);
  git(checkout, "switch", "--detach", `refs/tags/${tag}`);
  verifyTargetCheckout(checkout, target);
  npm(checkout, "ci");
  npm(checkout, "run", "web:build");
  verifyTargetCheckout(checkout, target);
  await buildUnderLauncher(checkout, launcherLock.server);
  lock.assertHeld();
  if (!launcherLock.isHeld()) throw new Error(custodyRequired);
  return checkout;
}
async function acquireLifetimeBeforeDeadline(workspace: string, backup: "publishing" | "settled", deadline: number,
  claimLauncher: ((deadline: number) => Promise<boolean>) | undefined) {
  if (backup === "settled" && claimLauncher !== undefined && !await claimLauncher(deadline)) {
    await sleep(pollMs);
    return;
  }
  try { return await acquireRuntimeLifetimeLock(lockPort); }
  catch (error) {
    if (!(error instanceof RuntimeAlreadyRunningError)) throw error;
    if (backup === "settled") {
      if (shutdownBackupDispositionBeforeLock(workspace) !== "settled") return;
      if (systemClock.monotonicMs() >= deadline) throw error;
    }
    await sleep(pollMs);
  }
}
async function hold(control: Control, claimLauncher?: (deadline: number) => Promise<boolean>) {
  const workspace = applicationDataWorkspace();
  if (control.lock !== undefined && shutdownBackupPendingWithLock(workspace, control.lock)) await close(control);
  let deadline = systemClock.monotonicMs() + startupTimeoutMs;
  let backupDeadline: number | undefined;
  while (control.lock === undefined) {
    const now = systemClock.monotonicMs();
    if (backupDeadline !== undefined && now >= backupDeadline) throw new Error("Shutdown backup is unfinished. Keep production stopped for recovery.");
    const backup = shutdownBackupDispositionBeforeLock(workspace);
    if (backup !== "settled") backupDeadline ??= now + SHUTDOWN_BACKUP_WAIT_MS;
    if (backup === "pending") {
      await sleep(pollMs);
      deadline += systemClock.monotonicMs() - now;
      continue;
    }
    control.lock = await acquireLifetimeBeforeDeadline(workspace, backup, deadline, claimLauncher);
    if (control.lock === undefined) {
      if (backup === "publishing") deadline += systemClock.monotonicMs() - now;
      continue;
    }
    if (shutdownBackupPendingWithLock(workspace, control.lock) || backup === "publishing") await close(control);
  }
  return control.lock;
}
function assertNoProductionListener(checkout: Control["checkout"]) {
  if (productionListener(checkout) !== undefined) throw new Error("The production dashboard still owns its HTTP listener.");
}
type CheckSubject = (lock: RuntimeLifetimeLock, checkout: string) => Promise<TestDataCommandOutcome>;
type QuitProcesses = ReturnType<typeof captureQuitProcesses>;
async function recoverDeployment(control: Control, target: PublishedReleaseTarget, startup: ReturnType<typeof releaseLaunch>) {
  const { report } = control;
  await startup.stop();
  const lock = await hold(control);
  assertNoProductionListener(control.checkout);
  lock.assertHeld();
  const publication = `GitHub published release merge ${target.commit}.`;
  if (control.checkout === undefined) throw new Error("Missing production checkout.");
  verifyTargetCheckout(control.checkout, target);
  report(`${publication} The production checkout remains at ${target.tag}. The dashboard is stopped.`);
}

async function deployAndRestartDashboard(control: Control, target: PublishedReleaseTarget, checkLookupSubject: CheckSubject, verifyTooling: (tree: string) => void) {
  const { report } = control;
  const startup = releaseLaunch(report);
  startup.watchInterrupts();
  try {
    if (target.tree !== target.approvedTree) throw new Error("Published release tree differs from the approved staging tree.");
    const checkout = await prepareCheckout(control, target);
    verifyTargetCheckout(checkout, target);
    verifyTooling(target.tree);
    await probeProductionDashboard({
      checkout, origin, target, git: (...args) => git(checkout, ...args),
      stop: startup.stop,
      signal: startup.signal,
      verifyCheckout: () => verifyTargetCheckout(checkout, target),
      waitForReady: async () => {
        verifyTargetCheckout(checkout, target);
        await close(control);
        await closeLauncher(control);
        return await startup.waitForReady(checkout, target);
      },
      assertListener: pid => startup.assertListener(checkout, pid),
      complete: async () => {
        await verifyLookup(startup);
        verifyTargetCheckout(checkout, target);
        await startup.completeSmoke(checkout);
      },
      checkLookupSubject: () => {
        const { lock } = control;
        if (lock === undefined || control.launcherLock?.isHeld() !== true) throw new Error("Stopped dashboard custody is required before the test-data check.");
        return checkLookupSubject(lock, checkout);
      },
    }, report);
  } catch (error) {
    const failure: unknown = startup.signal.aborted ? startup.signal.reason : error;
    report("Checkout rollback cannot undo storage conversion. Keep Relay stopped and recover forward with a compatible release. Do not start a login-era tag.");
    try {
      await recoverDeployment(control, target, startup);
    } catch (recoveryError) {
      const message = failure instanceof Error ? failure.message : "The production release check failed.";
      throw new Error(`${message} Stopped forward recovery custody could not be confirmed.`, { cause: recoveryError });
    }
    throw failure;
  } finally {
    startup.unwatchInterrupts();
  }
  report("Production Person Lookup passed with zero write intents, write attempts, and confirmed operations.");
  report("The production dashboard is ready.");
}

async function verifyLookup(startup: ReturnType<typeof releaseLaunch>) {
  try {
    const session = startup.session();
    if (session === undefined) throw new Error("Missing production session.");
    await session.confirm();
    await probeProductionPersonLookup(session.query, startup.signal);
    await session.confirm();
  } catch (error) {
    if (error instanceof ProductionSmokeError) throw error;
    throw new Error("Production release lookup failed.", { cause: error });
  }
}
async function claimStoppedLauncher(control: Control, processes: QuitProcesses | undefined, deadline: number) {
  if (control.launcherLock !== undefined) return true;
  if (processes !== undefined) {
    const exited = processes.exited();
    const now = systemClock.monotonicMs();
    if (exited ? now > deadline : now >= deadline) throw new ProductionQuitHoldError("The old dashboard processes did not prove exit in time.");
    if (!exited) return false;
  }
  const lock = await acquireProductionLauncherLock();
  if (lock === undefined) throw new ProductionQuitHoldError("Could not acquire stopped production launcher custody.");
  control.launcherLock = lock;
  return true;
}

async function requestIdleQuit(checkout: string, report: Control["report"]) {
  try {
    assertNoOutstandingShutdownQuit();
    const listener = productionListener(checkout);
    if (listener === undefined) return undefined;
    const processes = captureQuitProcesses(listener.pid, checkout);
    const complete = await quitIdleDashboard(() => {
      const current = productionListener(checkout);
      if (current?.pid !== listener.pid || current.generation !== listener.generation) throw new Error("The dashboard listener changed.");
      processes.assertCurrent();
    }, report);
    return { processes, complete };
  } catch (cause) {
    if (cause instanceof ProductionQuitHoldError) throw cause;
    throw new Error("Could not verify dashboard ownership, session or idle quit. Check for an interrupted quit before taking action. "
      + "If the older version is still running normally, resolve all unfinished runs and use its Quit command when idle. "
      + "Confirm shutdown and backup before retrying. Do not force quit.", { cause });
  }
}

async function stopIdleDashboard(control: Control) {
  if (process.platform !== "darwin") throw new Error("Production deployment is supported on the release Mac.");
  if (runtimeProfile !== "production") throw new Error("The release requires the production runtime profile.");
  const checkout = join(realpathSync(homedir()), "Projects", "hr-relay-production");
  control.checkout = checkout;
  cleanCheckout(checkout);
  const quit = await requestIdleQuit(checkout, control.report);
  const lock = await hold(control, deadline => claimStoppedLauncher(control, quit?.processes, deadline));
  assertNoProductionListener(checkout);
  await verifyStoppedShutdown(() => {
    lock.assertHeld();
    if (control.launcherLock?.isHeld() !== true
      || quit?.processes.exited() === false || productionListener(checkout) !== undefined
      || shutdownBackupPendingWithLock(applicationDataWorkspace(), lock)) {
      throw new ProductionQuitHoldError("Stopped dashboard and backup custody could not be confirmed.");
    }
  }, quit?.complete);
  assertStoppedReleaseControl(applicationDataWorkspace(), lock);
  cleanCheckout(checkout);
}

export function productionRelease(report: (message: string) => void) {
  const control: Control = { checkout: undefined, lock: undefined, report };
  return {
    stopIdleDashboard: () => stopIdleDashboard(control),
    deployAndRestartDashboard: (target: PublishedReleaseTarget, check: CheckSubject, verifyTooling: (tree: string) => void) => deployAndRestartDashboard(control, target, check, verifyTooling),
    close: async () => {
      try { await close(control); }
      finally { await closeLauncher(control); }
    },
  };
}
