import { LAUNCHER_STOP_MS, reportIncompleteStop } from "../../src/backend/app/bootstrap/stop-limit.js";
import { checkedLocalAppData, onDevelopmentChildClose, spawnDevelopmentChild, stopDevelopmentChild } from "./windows-launch.js";
import { forceLauncherStop } from "./launcher-stop.js";
import { runSeededDashboard, type SeededRequest } from "./seeded.js";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, SEEDED_LAUNCH_ENV, readRuntimeProfile, RUNTIME_PROFILE_ENV,
  readDisposableProfileWorkspace, workerBootstrapEnvironment,
} from "../../src/models/config/secrets.js";
import { DASHBOARD_LAUNCH_NONCE_ENV, DashboardLaunchNonceSchema } from "../../src/backend/transports/http/frontend-owner.js";
import { backendEntry, workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { ignoreClosedStandardOutputs, TERMINAL_CLOSE_SIGNALS } from "../../src/backend/app/host/closed-terminal.js";
import { reserveSeededFolders, validateSeededLaunch } from "../../src/backend/app/config/launch-workspace.js";
import { runtimeProfiles, defineSeededLaunch, SeededLaunchRefusedError, type SeededLaunch, type RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import { bindLauncherLock, closeServer } from "./launcher-bind.js";
import { branchEnvironment, checkoutBranch, resolveCheckoutProfile, type CheckoutProfile } from "./checkout-profile.js";
import { publishFrontendOwner, releaseFrontendOwner, viteLaunchArgs, windowLaunch, windowOption } from "./frontend-launch.js";
import { CopyDuoScreensSchema, type CopyDuoScreen } from "../../src/models/profiles/profile.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const STARTUP_PROGRESS_MS = 30_000;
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
  readonly window?: true;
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
    ...(process.platform === "win32" ? { LOCALAPPDATA: checkedLocalAppData() } : {}) };
}
export async function launchDashboard(options: DashboardLauncherOptions): Promise<number> {
  if (options.mode === "web" || options.profile === undefined) return runDevDashboard(options);
  const ports = options.branch?.binding ?? runtimeProfiles[options.profile];
  const lock = await bindLauncherLock(ports.launcherLockPort);
  if (lock === undefined) throw new Error("dashboard launcher already running");
  try { return await runDevDashboard(options); }
  finally { await closeServer(lock); }
}
function frontendOwnerPath(options: DashboardLauncherOptions, profile: RuntimeProfile) {
  return options.frontendOwnerFile ?? join(repositoryRoot, "node_modules", ".cache", "relay-dashboard",
    profile === "production" ? "frontend-owner" : `frontend-owner-${options.branch?.binding.folder ?? profile}`);
}

function launchWorkspace(options: DashboardLauncherOptions) {
  return options.branch?.workspace ?? options.copySignin?.fixtureWorkspace ?? readDisposableProfileWorkspace();
}
function launchConfig(options: DashboardLauncherOptions) {
  const seededEnvironment = seededChildEnvironment(options);
  const mode = options.mode ?? "dashboard";
  const profile = options.profile ?? readRuntimeProfile();
  if (process.platform === "win32" && profile !== "production" && !seededEnvironment) checkedLocalAppData();
  const copySignin = options.copySignin;
  if (copySignin !== undefined && (profile !== "staging" && profile !== "development" || mode !== "dashboard")) {
    throw new Error("copy-signin-profile-refused");
  }
  const frontendOwnerFile = frontendOwnerPath(options, profile);
  const writeError = options.writeError ?? ((message: string) => { process.stderr.write(message); });
  const marker = mode === "web" ? `${frontendOwnerFile}.web.stop-incomplete` : undefined;
  if (marker !== undefined) reportIncompleteStop(marker, message => writeError(`${message}\n`));
  const workspace = launchWorkspace(options);
  return { seededEnvironment, mode, profile, copySignin, frontendOwnerFile, writeError, marker, workspace };
}

export function runDevDashboard(options: DashboardLauncherOptions = {}): Promise<number> {
  const config = launchConfig(options);
  const { seededEnvironment, mode, profile, copySignin, frontendOwnerFile, writeError } = config;
  let launchNonce: string;
  try {
    launchNonce = mode === "web" ? DashboardLaunchNonceSchema.parse(readFileSync(frontendOwnerFile, "utf8"))
      : DashboardLaunchNonceSchema.parse(randomBytes(32).toString("hex"));
  } catch (error) {
    if (!(mode === "web" && error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    writeError('[dashboard] Start npm run backend first and wait for "listening".\n');
    return Promise.resolve(1);
  }
  const webArgs = mode === "backend" ? undefined : options.webArgs ?? viteLaunchArgs(repositoryRoot);
  const window = options.window === undefined ? undefined : windowLaunch(repositoryRoot, { ...options, profile });
  const childEnvironment = { ...(seededEnvironment ?? {
    ...process.env, [RUNTIME_PROFILE_ENV]: profile, ...branchEnvironment(options.branch), [SEEDED_LAUNCH_ENV]: undefined, [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1",
    ...(copySignin === undefined ? {} : { DEBUG: undefined, PWDEBUG: undefined, NODE_DEBUG: undefined }),
  }), [DASHBOARD_LAUNCH_NONCE_ENV]: launchNonce };
  const releaseSeeded = options.seeded === undefined ? () => undefined : reserveSeededFolders(options.seeded, launchNonce);
  const signals = options.signals ?? process;
  return new DashboardSession({ ...config, launchNonce, webArgs, window, childEnvironment, releaseSeeded, signals }).start(options);
}

type SessionConfig = ReturnType<typeof launchConfig> & {
  launchNonce: string;
  webArgs: readonly string[] | undefined;
  window: ReturnType<typeof windowLaunch> | undefined;
  childEnvironment: NodeJS.ProcessEnv;
  releaseSeeded: () => void;
  signals: EventEmitter;
};
class DashboardSession {
  private readonly managed: Managed[] = [];
  private stopping = false;
  private finished = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private result = 0;
  private forwardedSignal: NodeJS.Signals | undefined;
  private ready = false;
  private progress: ReturnType<typeof setInterval> | undefined;
  private readonly completion = Promise.withResolvers<number>();
  private readonly onInterrupt = () => this.stop("SIGINT", 0);
  private readonly onTerminate = () => this.stop("SIGTERM", 0);
  private readonly onTerminalClose = () => this.stop("SIGHUP", 0);

  constructor(private readonly config: SessionConfig) {}

  private stopProgress(): void {
    if (this.progress === undefined) return;
    clearInterval(this.progress);
    this.progress = undefined;
  }

  private completeIfClosed(expired = false): void {
    const { signals, mode, frontendOwnerFile, launchNonce, writeError, releaseSeeded } = this.config;
    if (this.finished || !this.stopping || !expired && !this.managed.every(item => item.closed)) return;
    this.finished = true;
    signals.removeListener("SIGINT", this.onInterrupt);
    signals.removeListener("SIGTERM", this.onTerminate);
    for (const signal of TERMINAL_CLOSE_SIGNALS) signals.removeListener(signal, this.onTerminalClose);
    clearTimeout(this.deadline);
    if (mode === "backend" && this.ready && !releaseFrontendOwner(frontendOwnerFile, launchNonce, writeError)) this.result = 1;
    try { releaseSeeded(); }
    catch {
      writeError("[dashboard] could not clean up the seeded launch directories.\n");
      this.result = 1;
    }
    this.completion.resolve(this.result);
  }

  private stop(signal: NodeJS.Signals, code: number): void {
    if (this.stopping) return;
    this.stopping = true;
    this.result = code;
    this.forwardedSignal = signal;
    this.deadline = setTimeout(() => {
      this.result = 1;
      const { marker, workspace, profile, seededEnvironment, writeError } = this.config;
      const open = this.managed.filter(item => !item.closed);
      const backend = seededEnvironment ? undefined : open.find(item => item.name === "bff")?.child;
      void forceLauncherStop(open.map(item => item.child), backend, { marker, workspace, profile }, message => writeError(`${message}\n`))
        .finally(() => this.completeIfClosed(process.platform !== "win32"));
    }, LAUNCHER_STOP_MS);
    this.stopProgress();
    for (const item of this.managed) {
      const { child, closed } = item;
      if (closed || child.exitCode !== null || child.signalCode !== null) continue;
      if (stopDevelopmentChild(child, signal, item.name === "bff" && this.config.profile !== "production")) item.signalSent = signal;
    }
    this.completeIfClosed();
  }

  private launch(name: string, args: readonly string[], { ipc = false, command = process.execPath } = {}): ChildProcess {
    const { childEnvironment, writeError } = this.config;
    const owned = command === process.execPath && this.config.profile !== "production";
    const child = spawnDevelopmentChild(command, args, {
      cwd: repositoryRoot,
      stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      env: childEnvironment,
    }, owned);
    const item: Managed = { name, child, closed: false };
    this.managed.push(item);
    child.on("error", (error) => {
      writeError(`[dashboard] could not start ${name}: ${error.message}\n`);
      if (this.stopping) this.result = 1;
      else this.stop("SIGTERM", 1);
    });
    child.on("exit", (code, signal) => {
      if (this.finished) return;
      if (!this.stopping) {
        const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
        writeError(`\n[dashboard] ${name} stopped (${how}); stopping the rest.\n`);
        this.stop("SIGTERM", code ?? 1);
      } else if (this.result === 0) {
        if (name === "web" && code === 143 && item.signalSent === "SIGTERM") return;
        if (code !== null && code !== 0) this.result = code;
        else if (signal !== null && signal !== this.forwardedSignal) this.result = 1;
      }
    });
    onDevelopmentChildClose(child, () => {
      item.closed = true;
      this.completeIfClosed();
    });
    return child;
  }

  start(options: DashboardLauncherOptions) {
    const { signals, mode, webArgs, profile, copySignin, writeError } = this.config;
    const done = this.completion.promise;
    signals.on("SIGINT", this.onInterrupt);
    signals.on("SIGTERM", this.onTerminate);
    ignoreClosedStandardOutputs();
    for (const signal of TERMINAL_CLOSE_SIGNALS) signals.on(signal, this.onTerminalClose);

    if (mode === "web" && webArgs !== undefined) {
      this.ready = true;
      this.launch("web", webArgs);
      return done;
    }
    const backend = this.launch("bff", [...workerExecArgv(["--conditions=development"]), ...(options.seeded !== undefined
      ? [fileURLToPath(new URL("../../src/backend/app/bootstrap/seeded-dashboard.ts", import.meta.url))] : backendCommand(profile, copySignin))], { ipc: true });
    this.progress = setInterval(() => {
      if (this.stopping || this.ready) return;
      writeError("[dashboard] still starting (preparing saved data)...\n");
    }, STARTUP_PROGRESS_MS);
    backend.on("message", (message: unknown) => this.handleMessage(message));
    return done;
  }

  private handleMessage(message: unknown) {
    const { copySignin } = this.config;
    if (this.stopping || message === null || typeof message !== "object" || !("type" in message)) return;
    if (copySignin !== undefined && message.type === "relay-copy-signin-phone") {
      copySignin.phone();
      return;
    }
    if (copySignin !== undefined && message.type === "relay-copy-signin-screens" && "screens" in message) {
      const screens = CopyDuoScreensSchema.safeParse(message.screens);
      if (screens.success) copySignin.screens?.(screens.data);
      return;
    }
    if (this.ready || message.type !== "hrauto-dashboard-ready") return;
    this.publishReady();
  }

  private publishReady() {
    const { copySignin, webArgs, window, launchNonce, frontendOwnerFile, writeError } = this.config;
    this.ready = true;
    this.stopProgress();
    if (webArgs !== undefined) {
      this.launch("web", webArgs);
      if (window !== undefined) this.launch("window", window.args, { ipc: true, command: window.command });
      copySignin?.ready(launchNonce);
    }
    else if (!publishFrontendOwner(frontendOwnerFile, launchNonce, writeError)) this.stop("SIGTERM", 1);
  }
}

export function launchOptionsFromArguments(args: readonly string[], checkout = repositoryRoot): DashboardLauncherOptions | SeededRequest {
  const { values } = parseArgs({ args: [...args], options: {
    profile: { type: "string" }, "backend-only": { type: "boolean" }, "web-only": { type: "boolean" },
    seeded: { type: "boolean" }, scenario: { type: "string" }, ref: { type: "string" },
    window: { type: "boolean" },
  } });
  const mode = values["backend-only"] ? "backend" : values["web-only"] ? "web" : "dashboard";
  if (values.profile !== undefined) throw new TypeError("The checkout branch selects the profile. Start with npm run dashboard.");
  const window = values.window ? windowOption(mode, values.ref) : {};
  if (values.seeded) {
    if (mode !== "dashboard") throw new SeededLaunchRefusedError("launch", "requires the combined dashboard");
    const branch = checkoutBranch(checkout);
    if (branch === "main") throw new SeededLaunchRefusedError("launch", "production cannot start seeded");
    return { branch, profile: branch === "staging" ? "staging" : "development", scenario: values.scenario ?? "everyday", ...window,
      ...(values.ref === undefined ? {} : { ref: values.ref }) };
  }
  if (values.ref !== undefined || values.scenario !== undefined) throw new SeededLaunchRefusedError("launch", "--ref and --scenario require --seeded");
  return { mode, ...window, ...resolveCheckoutProfile(checkout) };
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const options = launchOptionsFromArguments(process.argv.slice(2));
  if ("scenario" in options) await runSeededDashboard(options);
  else process.exitCode = await launchDashboard(options);
}
