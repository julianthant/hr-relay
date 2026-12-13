import { runSeededDashboard, type SeededRequest } from "./seeded.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, SEEDED_LAUNCH_ENV, readRuntimeProfile, RUNTIME_PROFILE_ENV,
  windowsLocalApplicationData, workerBootstrapEnvironment,
} from "../../src/models/config/secrets.js";
import {
  DASHBOARD_LAUNCH_NONCE_ENV,
  DashboardLaunchNonceSchema,
} from "../../src/backend/transports/http/frontend-owner.js";

import { backendEntry, workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { reserveSeededFolders, validateSeededLaunch } from "../../src/backend/app/config/launch-workspace.js";
import { runtimeProfiles, defineSeededLaunch, SeededLaunchRefusedError, type SeededLaunch, type RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import { bindLauncherLock, closeServer } from "./launcher-bind.js";
import { branchEnvironment, checkoutBranch, resolveCheckoutProfile, type CheckoutProfile } from "./checkout-profile.js";
import { CopyDuoScreensSchema, type CopyDuoScreen } from "../../src/models/profiles/profile.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const STARTUP_PROGRESS_MS = 30_000;
const VitePackageSchema = z.object({ bin: z.object({ vite: z.string().min(1) }) });

function viteLaunchArgs(): readonly string[] {
  const viteRoot = join(repositoryRoot, "node_modules", "vite");
  const { bin } = VitePackageSchema.parse(JSON.parse(readFileSync(join(viteRoot, "package.json"), "utf8")));
  return [join(viteRoot, bin.vite), "--config", "vite.dashboard.config.ts"];
}

interface Managed {
  readonly name: string;
  readonly child: ChildProcess;
  closed: boolean;
  signalSent?: NodeJS.Signals;
}

export interface DashboardLauncherOptions {
  readonly mode?: "dashboard" | "backend" | "web";
  readonly profile?: RuntimeProfile;
  readonly branch?: CheckoutProfile["branch"];
  readonly seeded?: SeededLaunch;
  readonly webArgs?: readonly string[];
  readonly frontendOwnerFile?: string;
  readonly signals?: EventEmitter;
  readonly writeError?: (message: string) => void;
  readonly copySignin?: Readonly<{ backendEntry: string; fixtureWorkspace?: string; skipQueuedRestore?: true;
    ready(launchNonce: string): void; phone(): void; screens?(screens: readonly CopyDuoScreen[]): void }>;
}

function backendCommand(profile: RuntimeProfile, copySignin: DashboardLauncherOptions["copySignin"]): readonly string[] {
  if (copySignin === undefined) return [fileURLToPath(backendEntry(new URL("./secure-env-bootstrap.js", import.meta.url))), "cli", "dashboard"];
  return [copySignin.backendEntry, "--owned-backend", profile,
    ...(copySignin.fixtureWorkspace === undefined ? [] : [copySignin.fixtureWorkspace]),
    ...(copySignin.skipQueuedRestore ? ["--skip-queued-restore"] : [])];
}

function seededChildEnvironment(options: DashboardLauncherOptions): NodeJS.ProcessEnv | undefined {
  if (options.seeded === undefined) return undefined;
  const seeded = validateSeededLaunch(defineSeededLaunch(options.seeded));
  if ((options.mode !== undefined && options.mode !== "dashboard") || options.profile === "production" || options.copySignin !== undefined) {
    throw new SeededLaunchRefusedError("launch", "requires the combined dashboard on a non-production checkout");
  }
  return { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: options.profile ?? "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    [SEEDED_LAUNCH_ENV]: JSON.stringify(seeded),
    ...(process.platform === "win32" ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
}

export async function launchDashboard(options: DashboardLauncherOptions): Promise<number> {
  if (options.mode === "web" || options.profile === undefined) return runDevDashboard(options);
  const ports = options.branch?.binding ?? runtimeProfiles[options.profile];
  const lock = await bindLauncherLock(ports.launcherLockPort);
  if (lock === undefined) throw new Error("dashboard launcher already running");
  try { return await runDevDashboard(options); }
  finally { await closeServer(lock); }
}

export function runDevDashboard(options: DashboardLauncherOptions = {}): Promise<number> {
  const seededEnvironment = seededChildEnvironment(options);
  const mode = options.mode ?? "dashboard";
  const profile = options.profile ?? readRuntimeProfile();
  const copySignin = options.copySignin;
  if (copySignin !== undefined && (profile !== "staging" && profile !== "development" || mode !== "dashboard")) {
    throw new Error("copy-signin-profile-refused");
  }
  const frontendOwnerFile = options.frontendOwnerFile ?? join(repositoryRoot, "node_modules", ".cache", "relay-dashboard", profile === "production" ? "frontend-owner" : `frontend-owner-${options.branch?.binding.folder ?? profile}`);
  const writeError = options.writeError ?? ((message: string) => { process.stderr.write(message); });
  let launchNonce: string;
  try {
    launchNonce = mode === "web" ? DashboardLaunchNonceSchema.parse(readFileSync(frontendOwnerFile, "utf8"))
      : DashboardLaunchNonceSchema.parse(randomBytes(32).toString("hex"));
  } catch (error) {
    if (!(mode === "web" && error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    writeError('[dashboard] Start npm run backend first and wait for "listening".\n');
    return Promise.resolve(1);
  }
  const webArgs = mode === "backend" ? undefined : options.webArgs ?? viteLaunchArgs();
  const childEnvironment = { ...(seededEnvironment ?? {
    ...process.env, [RUNTIME_PROFILE_ENV]: profile, ...branchEnvironment(options.branch), [SEEDED_LAUNCH_ENV]: undefined, [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1",
    ...(copySignin === undefined ? {} : { DEBUG: undefined, PWDEBUG: undefined, NODE_DEBUG: undefined }),
  }), [DASHBOARD_LAUNCH_NONCE_ENV]: launchNonce };
  const releaseSeeded = options.seeded === undefined ? () => undefined : reserveSeededFolders(options.seeded, launchNonce);
  const signals = options.signals ?? process;
  const managed: Managed[] = [];
  let stopping = false;
  let result = 0;
  let forwardedSignal: NodeJS.Signals | undefined;
  let ready = false;
  let progress: ReturnType<typeof setInterval> | undefined;
  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>(resolve => { finish = resolve; });

  function stopProgress(): void {
    if (progress === undefined) return;
    clearInterval(progress);
    progress = undefined;
  }

  function completeIfClosed(): void {
    if (!stopping || !managed.every(item => item.closed)) return;
    signals.removeListener("SIGINT", onInterrupt);
    signals.removeListener("SIGTERM", onTerminate);
    if (mode === "backend" && ready) {
      try { if (readFileSync(frontendOwnerFile, "utf8") === launchNonce) unlinkSync(frontendOwnerFile); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          writeError("[dashboard] frontend ownership handoff cleanup failed.\n"); result = 1;
        }
      }
    }
    try { releaseSeeded(); }
    catch {
      writeError("[dashboard] could not clean up the seeded launch directories.\n");
      result = 1;
    }
    finish(result);
  }

  function stop(signal: NodeJS.Signals, code: number): void {
    if (stopping) return;
    stopping = true;
    result = code;
    forwardedSignal = signal;
    stopProgress();
    for (const item of managed) {
      const { child, closed } = item;
      if (!closed && child.exitCode === null && child.signalCode === null && child.kill(signal)) item.signalSent = signal;
    }
    completeIfClosed();
  }

  function launch(name: string, args: readonly string[], ipc = false): ChildProcess {
    const child = spawn(process.execPath, args, {
      cwd: repositoryRoot,
      stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      env: childEnvironment,
    });
    const item: Managed = { name, child, closed: false };
    managed.push(item);
    child.on("error", (error) => {
      writeError(`[dashboard] could not start ${name}: ${error.message}\n`);
      if (stopping) result = 1;
      else stop("SIGTERM", 1);
    });
    child.on("exit", (code, signal) => {
      if (!stopping) {
        const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
        writeError(`\n[dashboard] ${name} stopped (${how}); stopping the rest.\n`);
        stop("SIGTERM", code ?? 1);
      } else if (result === 0) {
        if (name === "web" && code === 143 && item.signalSent === "SIGTERM") return;
        if (code !== null && code !== 0) result = code;
        else if (signal !== null && signal !== forwardedSignal) result = 1;
      }
    });
    child.on("close", () => { item.closed = true; completeIfClosed(); });
    return child;
  }

  function onInterrupt(): void { stop("SIGINT", 0); }
  function onTerminate(): void { stop("SIGTERM", 0); }
  signals.on("SIGINT", onInterrupt);
  signals.on("SIGTERM", onTerminate);

  if (mode === "web" && webArgs !== undefined) {
    ready = true;
    launch("web", webArgs);
    return done;
  }
  const backend = launch("bff", [...workerExecArgv(["--conditions=development"]), ...(options.seeded !== undefined
    ? [fileURLToPath(new URL("../../src/backend/app/bootstrap/seeded-dashboard.ts", import.meta.url))] : backendCommand(profile, copySignin))], true);
  progress = setInterval(() => {
    if (stopping || ready) return;
    writeError("[dashboard] still starting (preparing saved data)...\n");
  }, STARTUP_PROGRESS_MS);
  backend.on("message", (message: unknown) => {
    if (!stopping && copySignin !== undefined && message !== null && typeof message === "object"
      && "type" in message && message.type === "relay-copy-signin-phone") {
      copySignin.phone();
      return;
    }
    if (!stopping && copySignin !== undefined && message !== null && typeof message === "object"
      && "type" in message && message.type === "relay-copy-signin-screens" && "screens" in message) {
      const screens = CopyDuoScreensSchema.safeParse(message.screens);
      if (screens.success) copySignin.screens?.(screens.data);
      return;
    }
    if (stopping || ready || message === null || typeof message !== "object"
      || !("type" in message) || message.type !== "hrauto-dashboard-ready") return;
    ready = true;
    stopProgress();
    if (webArgs !== undefined) { launch("web", webArgs); copySignin?.ready(launchNonce); }
    else {
      try {
        mkdirSync(dirname(frontendOwnerFile), { recursive: true });
        const temporary = `${frontendOwnerFile}.${process.pid}.tmp`;
        writeFileSync(temporary, launchNonce, { flag: "wx", mode: 0o600 });
        renameSync(temporary, frontendOwnerFile);
      } catch {
        writeError("[dashboard] frontend ownership handoff failed.\n");
        stop("SIGTERM", 1);
      }
    }
  });
  return done;
}

export function launchOptionsFromArguments(args: readonly string[], checkout = repositoryRoot): DashboardLauncherOptions | SeededRequest {
  const { values } = parseArgs({ args: [...args], options: {
    profile: { type: "string" }, "backend-only": { type: "boolean" }, "web-only": { type: "boolean" },
    seeded: { type: "boolean" }, scenario: { type: "string" }, ref: { type: "string" },
  } });
  const mode = values["backend-only"] ? "backend" : values["web-only"] ? "web" : "dashboard";
  if (values.profile !== undefined) throw new TypeError("The checkout branch selects the profile. Start with npm run dashboard.");
  if (values.seeded) {
    if (mode !== "dashboard") throw new SeededLaunchRefusedError("launch", "requires the combined dashboard");
    const branch = checkoutBranch(checkout);
    if (branch === "main") throw new SeededLaunchRefusedError("launch", "production cannot start seeded");
    return { branch, profile: branch === "staging" ? "staging" : "development", scenario: values.scenario ?? "everyday",
      ...(values.ref === undefined ? {} : { ref: values.ref }) };
  }
  if (values.ref !== undefined || values.scenario !== undefined) throw new SeededLaunchRefusedError("launch", "--ref and --scenario require --seeded");
  return { mode, ...resolveCheckoutProfile(checkout) };
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const options = launchOptionsFromArguments(process.argv.slice(2));
  if ("scenario" in options) await runSeededDashboard(options);
  else process.exitCode = await launchDashboard(options);
}
