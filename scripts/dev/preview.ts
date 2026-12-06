import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DASHBOARD_BUILD_REF_ENV } from "../../src/backend/app/composition/dashboard/build-identity.js";
import { workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { definePreviewRuntime, type PreviewRuntime } from "../../src/models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, windowsLocalApplicationData, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";

const BUILD = `
import { build } from "vite";
import { dashboardConfig } from "./vite.dashboard.config.ts";
await build({ ...dashboardConfig(process.argv[1]), configFile: false, envDir: false, logLevel: "warn", clearScreen: false });
`;

const SERVE = `
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { runDevDashboard } from "./scripts/dev/dashboard.ts";
const [bundle, binding] = process.argv.slice(1);
const signals = new EventEmitter();
const done = runDevDashboard({
  preview: JSON.parse(binding), signals,
  webArgs: [join(process.cwd(), "node_modules/vite/bin/vite.js"), "preview",
    "--config", "vite.dashboard.config.ts", "--outDir", bundle],
});
const stop = () => signals.emit("SIGTERM");
process.on("message", stop);
process.once("disconnect", stop);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.exitCode = await done;
if (process.connected) process.disconnect();
`;

class PreviewRefNotFoundError extends Error {
  constructor(ref: string, refs: string) {
    super(`Unknown preview ref ${JSON.stringify(ref)}. Available refs: HEAD${refs ? `, ${refs.split("\n").join(", ")}` : ""}.`);
    this.name = "PreviewRefNotFoundError";
  }
}

function git(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return result;
}

function gitOutput(cwd: string, args: readonly string[]): string {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`preview-git-${args[0]}: ${result.stderr.trim() || result.signal || result.status}`);
  return result.stdout.trim();
}

function resolveRef(cwd: string, ref: string): string {
  const result = git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (result.status === 0) return result.stdout.trim();
  if (result.status !== 1) throw new Error(`preview-git-rev-parse: ${result.stderr.trim() || result.signal || result.status}`);
  throw new PreviewRefNotFoundError(ref, gitOutput(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags"]));
}

async function allocate(storeDirectory: string): Promise<PreviewRuntime> {
  const listeners: RuntimeLifetimeLock[] = [];
  try {
    for (let index = 0; index < 3; index++) listeners.push(await RuntimeLifetimeLock.acquire(0));
    const [backendPort, lockPort, frontendPort] = listeners.map(listener => listener.port);
    return definePreviewRuntime({ storeDirectory, backendPort, lockPort, frontendPort });
  } finally { await Promise.all(listeners.map(listener => listener.close())); }
}

type Step = Readonly<{
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  ipc?: true;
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

async function runStep(command: string, args: readonly string[], step: Step): Promise<void> {
  if (step.signal.aborted) return;
  const child = spawn(command, args, {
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
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (code !== 0 && !(step.signal.aborted && signal === "SIGTERM")) {
      throw new Error(`preview-child-failed: ${String(code ?? signal)}`);
    }
  } finally { step.signal.removeEventListener("abort", stop); }
}

function install(step: Step): Promise<void> {
  const args = ["ci", "--prefer-offline"];
  return process.platform === "win32" ? runStep("cmd.exe", ["/d", "/c", "npm", ...args], step) : runStep("npm", args, step);
}

function runNode(args: readonly string[], step: Step): Promise<void> {
  return runStep(process.execPath, [...workerExecArgv(["--conditions=development"]), ...args], step);
}

async function buildAndServe(step: Step, temporary: string, { scenario, ref }: Readonly<{ scenario: string; ref: string | undefined }>): Promise<void> {
  const store = join(temporary, "store"), bundle = join(temporary, "dashboard");
  mkdirSync(store, { mode: 0o700 });
  await runNode(["scripts/seeds/scenarios.ts", scenario, store],
    { ...step, env: { ...step.env, [RUNTIME_PROFILE_ENV]: "development" } });
  await runNode(["--input-type=module", "--eval", BUILD, "--", bundle], { ...step, env: { ...step.env, [DASHBOARD_BUILD_REF_ENV]: ref } });
  if (step.signal.aborted) return;
  const binding = await allocate(store);
  await runNode(["--input-type=module", "--eval", SERVE, "--", bundle, JSON.stringify(binding)], { ...step, ipc: true });
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { ref: { type: "string" }, scenario: { type: "string", default: "everyday" } } });
  const source = gitOutput(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const commit = values.ref === undefined ? undefined : resolveRef(source, values.ref);
  const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: undefined,
    [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined, LOCALAPPDATA: windowsLocalApplicationData() };
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-preview-"));
  const checkout = join(temporary, "checkout");
  try {
    const step = { cwd: commit === undefined ? source : checkout, env, signal: controller.signal };
    if (commit !== undefined) {
      gitOutput(source, ["worktree", "add", "--detach", "--quiet", checkout, commit]);
      await install(step);
    }
    if (!controller.signal.aborted) await buildAndServe(step, temporary, values);
  } finally {
    try {
      if (existsSync(join(checkout, ".git"))) gitOutput(source, ["worktree", "remove", "--force", checkout]);
      rmSync(temporary, { recursive: true, force: true });
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}

await main();
