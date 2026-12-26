import { STOP_TIMEOUT_EXIT } from "../../src/backend/app/bootstrap/stop-limit.js";
import { leaveLauncherFiles, stopDeadline } from "./launcher-stop.js";
import { onTerminalStop } from "../../src/backend/app/host/closed-terminal.js";
import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { defineSeededLaunch, type SeededLaunch } from "../../src/models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { npmCommand } from "../ci/npm-command.js";
import { checkedLocalAppData, forceDevelopmentChild, onDevelopmentChildClose, spawnDevelopmentChild } from "./windows-launch.js";

const BUILD = `
import { build } from "vite";
import { dashboardConfig } from "./vite.dashboard.config.ts";
await build({ ...dashboardConfig(process.argv[1], process.argv[2]), configFile: false, envDir: false, logLevel: "warn", clearScreen: false });
`;

const SEEDED_SERVE_ENTRY = "scripts/dev/seeded-serve.ts";

class SeededRefUnsupportedError extends Error {
  constructor(ref: string, commit: string) {
    super(`Seeded ref ${JSON.stringify(ref)} (${commit.slice(0, 10)}) has no ${SEEDED_SERVE_ENTRY}, so it cannot serve seeded data. Choose a ref that includes seeded support.`);
    this.name = "SeededRefUnsupportedError";
  }
}

class SeededRefNotFoundError extends Error {
  constructor(ref: string, refs: string) {
    super(`Unknown seeded ref ${JSON.stringify(ref)}. Available refs: HEAD${refs ? `, ${refs.split("\n").join(", ")}` : ""}.`);
    this.name = "SeededRefNotFoundError";
  }
}

function git(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return result;
}

function gitOutput(cwd: string, args: readonly string[]): string {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`seeded-git-${args[0]}: ${result.stderr.trim() || result.signal || result.status}`);
  return result.stdout.trim();
}

function resolveRef(cwd: string, ref: string): string {
  const result = git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (result.status === 0) return result.stdout.trim();
  if (result.status !== 1) throw new Error(`seeded-git-rev-parse: ${result.stderr.trim() || result.signal || result.status}`);
  throw new SeededRefNotFoundError(ref, gitOutput(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags"]));
}

function requireSeededServeEntry(cwd: string, ref: string, commit: string): string {
  const result = git(cwd, ["cat-file", "-e", `${commit}:${SEEDED_SERVE_ENTRY}`]);
  if (result.status === 0) return commit;
  if (result.status !== 128) throw new Error(`seeded-git-cat-file: ${result.stderr.trim() || result.signal || result.status}`);
  throw new SeededRefUnsupportedError(ref, commit);
}

export async function allocate(storeDirectory: string): Promise<SeededLaunch> {
  const listeners: RuntimeLifetimeLock[] = [];
  try {
    for (let index = 0; index < 3; index++) listeners.push(await RuntimeLifetimeLock.acquire(0));
    const [backendPort, lockPort, frontendPort] = listeners.map(listener => listener.port);
    return defineSeededLaunch({ storeDirectory, backendPort, lockPort, frontendPort });
  } finally { await Promise.all(listeners.map(listener => listener.close())); }
}

type Step = Readonly<{
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  ipc?: true;
  temporary?: string;
}>;

function stopPreparation(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    child.kill();
    return;
  }
  try { process.kill(-pid, "SIGTERM"); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
}

class IncompleteSeededStop extends Error {}

function waitForStep(child: ChildProcess, step: Step) {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  if (process.platform !== "win32") {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
    return promise;
  }
  let failure: Error | undefined;
  let cancel: (() => void) | undefined;
  function expire(interrupt: boolean) {
    failure ??= new Error("seeded-stop-timeout");
    const incomplete = new IncompleteSeededStop("seeded-stop-incomplete", { cause: failure });
    if (interrupt) failure = incomplete;
    if (forceDevelopmentChild(child) && !interrupt) return;
    failure = incomplete;
    const marker = join(step.temporary ?? step.cwd, "stop-incomplete");
    const write = (message: string) => { process.stderr.write(`${message}\n`); };
    void leaveLauncherFiles([child], { marker }, "seeded folders", write)
      .then(() => reject(incomplete));
  }
  function boundStop() {
    cancel ??= stopDeadline([process], expire, !step.ipc || failure !== undefined);
  }
  step.signal.addEventListener("abort", boundStop, { once: true });
  child.on("error", error => {
    if (failure) return;
    failure = error;
    if (step.ipc && step.signal.aborted) return expire(false);
    boundStop();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) forceDevelopmentChild(child);
  });
  onDevelopmentChildClose(child, (code, signal) => {
    if (step.ipc && code === STOP_TIMEOUT_EXIT) reject(new IncompleteSeededStop("seeded-stop-incomplete"));
    else if (failure) reject(failure);
    else resolve({ code, signal });
  });
  return promise.finally(() => {
    cancel?.();
    step.signal.removeEventListener("abort", boundStop);
  });
}

async function runStep(command: string, args: readonly string[], step: Step): Promise<void> {
  if (step.signal.aborted) return;
  const child = spawnDevelopmentChild(command, args, {
    cwd: step.cwd, env: step.env, detached: process.platform !== "win32",
    stdio: step.ipc === true ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "inherit", "inherit"],
  });
  const stop = (): void => {
    if (step.ipc === true) {
      if (child.connected) child.send("stop");
    } else stopPreparation(child);
  };
  step.signal.addEventListener("abort", stop, { once: true });
  try {
    const { code, signal } = await waitForStep(child, step);
    if (code !== 0 && !(step.signal.aborted && signal === "SIGTERM")) {
      throw new Error(`seeded-child-failed: ${String(code ?? signal)}`);
    }
  } finally { step.signal.removeEventListener("abort", stop); }
}

function install(step: Step): Promise<void> {
  const { command, args } = npmCommand(["ci", "--prefer-offline"]);
  return runStep(command, args, step);
}

export function runNode(args: readonly string[], step: Step): Promise<void> {
  return runStep(process.execPath, [...workerExecArgv(["--conditions=development"]), ...args], step);
}

async function buildAndServe(step: Step, temporary: string, { scenario, ref, profile, branch, window }: SeededRequest): Promise<void> {
  const store = join(temporary, "store"), bundle = join(temporary, "dashboard");
  mkdirSync(store, { mode: 0o700 });
  await runNode(["scripts/seeds/scenarios.ts", scenario, store],
    { ...step, env: { ...step.env, [RUNTIME_PROFILE_ENV]: "development" } });
  await runNode(["--input-type=module", "--eval", BUILD, "--", bundle, ref ?? branch], step);
  if (step.signal.aborted) return;
  const binding = await allocate(store);
  await runNode([SEEDED_SERVE_ENTRY, bundle, JSON.stringify(binding), profile, ...(window ? ["window"] : [])], { ...step, ipc: true });
}

export type SeededRequest = Readonly<{
  branch: string;
  profile: "development" | "staging";
  scenario: string;
  ref?: string;
  window?: true;
}>;

function releaseTemporary(source: string, checkout: string, temporary: string) {
  if (existsSync(join(checkout, ".git"))) gitOutput(source, ["worktree", "remove", "--force", checkout]);
  rmSync(temporary, { recursive: true, force: true });
}

export async function runSeededDashboard(values: SeededRequest): Promise<void> {
  const source = gitOutput(fileURLToPath(new URL("../..", import.meta.url)), ["rev-parse", "--show-toplevel"]);
  const commit = values.ref === undefined ? undefined : requireSeededServeEntry(source, values.ref, resolveRef(source, values.ref));
  const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: undefined,
    [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined, LOCALAPPDATA: checkedLocalAppData() };
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  const dispose = onTerminalStop(stop);
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-"));
  const checkout = join(temporary, "checkout");
  let retain = false;
  try {
    const step = { temporary, cwd: commit === undefined ? source : checkout, env, signal: controller.signal };
    if (commit !== undefined) {
      gitOutput(source, ["worktree", "add", "--detach", "--quiet", checkout, commit]);
      await install(step);
    }
    if (!controller.signal.aborted) await buildAndServe(step, temporary, values);
  } catch (error) {
    if (!(error instanceof IncompleteSeededStop)) throw error;
    retain = true;
    process.exitCode = STOP_TIMEOUT_EXIT;
  } finally {
    try { if (!retain) releaseTemporary(source, checkout, temporary); }
    finally { dispose(); }
  }
}
