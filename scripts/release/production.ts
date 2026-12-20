import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import type { TestDataCommandOutcome } from "../../src/backend/app/test-data/compose.js";
import { acquireRuntimeLifetimeLock, RuntimeAlreadyRunningError, type RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { ApplicationLifecycleSchema } from "../../src/models/dashboard/application-lifecycle.js";
import { ProfileLoginRequestSchema, PublicProfileStateSchema } from "../../src/models/profiles/public-profile.js";
import { ApplicationCommandRequestSchema, CommandResultSchema } from "../../src/rules/commands/commands.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { backendBundle, GENERATION } from "../dev/relay-start.js";
import { remote, type PublishedReleaseTarget } from "./github.js";
import { probeProductionDashboard, probeProductionPersonLookup, ProductionSmokeError, type ProductionReleaseTarget } from "./production-smoke.js";
import { waitForIdleDashboard } from "./release.js";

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
  token: string | undefined;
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
  const deadline = systemClock.monotonicMs() + startupTimeoutMs;
  while (control.lock === undefined) {
    try { control.lock = await acquireRuntimeLifetimeLock(lockPort); }
    catch (error) {
      if (!(error instanceof RuntimeAlreadyRunningError) || systemClock.monotonicMs() >= deadline) throw error;
      await sleep(pollMs);
    }
  }
  if (listener(control.checkout) !== undefined) throw new Error("The production dashboard still owns its HTTP listener.");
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

const origin = `http://127.0.0.1:${backendPort}`;

const query = ({ token }: Control, path: string, body?: string) => fetch(origin + path, {
  method: body === undefined ? "GET" : "POST",
  headers: { ...(token === undefined ? {} : { "x-relay-session": token }),
    ...(body === undefined ? {} : { origin, "content-type": "application/json" }) },
  body,
  redirect: "error",
  signal: AbortSignal.timeout(5000),
});

async function signIn(control: Control) {
  if (!process.stdin.isTTY) throw new Error("Run the release from an interactive terminal to sign in to the dashboard.");
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  let email: string;
  try { email = await terminal.question("Production Relay sign-in email: "); }
  finally { terminal.close(); }
  const password = execFileSync("/bin/bash", ["-c", 'IFS= read -r -s -p "Production Relay password: " password && printf "%s" "$password"'], {
    encoding: "utf8", stdio: ["inherit", "pipe", "inherit"],
  });
  process.stderr.write("\n");
  const request = ProfileLoginRequestSchema.parse({ email, password });
  const response = await query(control, "/api/v1/profile/sign-in", JSON.stringify(request));
  const state: unknown = await response.json();
  control.token = response.headers.get("x-relay-session") ?? undefined;
  if (!response.ok || PublicProfileStateSchema.safeParse(state).data?.state !== "active" || control.token === undefined) {
    throw new Error("Production Relay sign-in did not return an active session.");
  }
}

async function snapshot(control: Control) {
  const response = await query(control, "/api/v1/application-lifecycle");
  if (!response.ok) throw new Error("Could not read live run status. Supply the active production dashboard session.");
  const body: unknown = await response.json();
  return ApplicationLifecycleSchema.parse(body);
}

interface Startup {
  child?: ChildProcess;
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
      const response = await fetch(`${origin}/api/v1/profile/state`, { signal: AbortSignal.timeout(5000), redirect: "error" });
      const state: unknown = await response.json();
      const started = PublicProfileStateSchema.safeParse(state).data?.state;
      if (response.ok && (started === "active" || started === "signed-out")) return pid;
      throw new Error("The production listener did not return the expected ready state.");
    }
    await sleep(pollMs);
  }
  throw new Error("Production dashboard startup could not be confirmed within 60 seconds.");
}

function assertListener({ child }: Startup, checkout: string, pid: string) {
  if (child === undefined || spawnedListener(child, checkout) !== pid) throw new Error("The production dashboard listener changed during the smoke.");
}

type CheckSubject = (lock: RuntimeLifetimeLock, checkout: string) => Promise<TestDataCommandOutcome>;

async function deployAndRestartDashboard(control: Control, { previous, ...target }: PublishedReleaseTarget,
  postSmokeLookup?: () => Promise<void>, checkLookupSubject?: CheckSubject) {
  const { report } = control;
  const startup: Startup = {};
  try {
    const checkout = prepareCheckout(control, target);
    await probeProductionDashboard({
      checkout, origin, target, git: (...args) => git(checkout, ...args),
      stop: () => stop(startup),
      waitForReady: () => waitForReady(control, startup, checkout),
      assertListener: pid => assertListener(startup, checkout, pid),
      ...(checkLookupSubject === undefined ? {} : { checkLookupSubject: () => {
        const { lock } = control;
        if (lock === undefined) throw new Error("Stopped dashboard custody is required before the test-data check.");
        return checkLookupSubject(lock, checkout);
      } }),
    }, report);
    try { await postSmokeLookup?.(); }
    catch (error) {
      if (error instanceof ProductionSmokeError) throw error;
      throw new Error("Production release lookup failed.", { cause: error });
    }
  } catch (error) {
    try {
      await stop(startup);
      await hold(control);
      const main = `GitHub main remains at the new merge ${target.commit}.`;
      if (previous === undefined) {
        report(`${main} No previous release tag was found. The dashboard is stopped.`);
      } else {
        prepareCheckout(control, previous);
        report(`${main} The production checkout is at ${previous.tag}. The dashboard is stopped.`);
      }
    } catch (rollbackError) {
      const failure = error instanceof Error ? error.message : "The production release check failed.";
      throw new Error(`${failure} Local rollback could not be confirmed.`, { cause: rollbackError });
    }
    throw error;
  }
  report(postSmokeLookup === undefined ? "The production dashboard is ready for sign-in." : "The production dashboard is ready.");
}

async function stopIdleDashboard(control: Control) {
  const { report } = control;
  if (process.platform !== "darwin") throw new Error("Production deployment is supported on the release Mac.");
  control.checkout = join(realpathSync(homedir()), "Projects", "hr-relay-production");
  cleanCheckout(control.checkout);
  const pid = listener(control.checkout);
  if (pid !== undefined) {
    await signIn(control);
    while (true) {
      const status = await waitForIdleDashboard(() => snapshot(control), () => sleep(pollMs), report);
      if (status.state !== "ready" || listener(control.checkout) !== pid) throw new Error("The production dashboard changed while preparing to quit.");
      const request = ApplicationCommandRequestSchema.parse({ family: "application", type: "pause-all-and-quit",
        commandId: randomUUID(), requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), source: "dashboard",
        target: { runtimeGeneration: status.runtimeGeneration }, payload: { confirmed: true, targets: [] } });
      const response = await query(control, "/api/v1/commands", JSON.stringify(request));
      const body: unknown = await response.json();
      const outcome = CommandResultSchema.parse(body);
      if (outcome.commandId !== request.commandId) throw new Error("The dashboard quit reply did not match the request.");
      if (response.ok && outcome.state === "applied") break;
      if (outcome.state !== "rejected" || outcome.code !== "policy-refused" || (await snapshot(control)).targets.length === 0) {
        throw new Error("Relay refused to quit. Preserve the running dashboard and inspect its status.");
      }
    }
  }
  await hold(control);
}

async function lookupPerson(control: Control) {
  control.token = undefined;
  await signIn(control);
  await probeProductionPersonLookup((path, body) => query(control, path, body));
  control.report("Production Person Lookup passed with zero write intents, write attempts, and confirmed operations.");
}

export function productionRelease(report: (message: string) => void) {
  const control: Control = { checkout: undefined, lock: undefined, token: undefined, report };
  return {
    stopIdleDashboard: () => stopIdleDashboard(control),
    lookupPerson: () => lookupPerson(control),
    deployAndRestartDashboard: (target: PublishedReleaseTarget, lookup?: () => Promise<void>, check?: CheckSubject) =>
      deployAndRestartDashboard(control, target, lookup, check),
    close: () => close(control),
  };
}
