import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, PREVIEW_RUNTIME_ENV, readRuntimeProfile, RUNTIME_PROFILE_ENV,
  windowsLocalApplicationData, workerBootstrapEnvironment,
} from "../../src/models/config/secrets.js";
import {
  DASHBOARD_LAUNCH_NONCE_ENV,
  DashboardLaunchNonceSchema,
} from "../../src/backend/transports/http/frontend-owner.js";

import { backendEntry, workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { reservePreviewFolders, validatePreviewRuntime } from "../../src/backend/app/config/launch-workspace.js";
import { runtimeProfiles, definePreviewRuntime, PreviewRuntimeRefusedError, type PreviewRuntime, type RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import { bindLauncherLock, closeServer } from "./launcher-bind.js";
import { branchEnvironment, resolveCheckoutProfile, type CheckoutProfile } from "./checkout-profile.js";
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
  readonly preview?: PreviewRuntime;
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

function previewChildEnvironment(options: DashboardLauncherOptions): NodeJS.ProcessEnv | undefined {
  if (options.preview === undefined) return undefined;
  const preview = validatePreviewRuntime(definePreviewRuntime(options.preview));
  if ((options.mode !== undefined && options.mode !== "dashboard") || options.profile !== undefined || options.copySignin !== undefined) {
    throw new PreviewRuntimeRefusedError("launch", "requires the combined dashboard without an installed profile");
  }
  return { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    [PREVIEW_RUNTIME_ENV]: JSON.stringify(preview),
    ...(process.platform === "win32" ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
}

function launchPort(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

export async function launchDashboard(options: DashboardLauncherOptions): Promise<number> {
  if (options.mode === "web" || options.profile === undefined) return runDevDashboard(options);
  const ports = options.branch?.binding ?? runtimeProfiles[options.profile];
  const lock = await bindLauncherLock(ports.launcherLockPort);
  if (lock === undefined) throw new Error("dashboard launcher already running");
  try { return await runDevDashboard(options); }
  finally { await closeServer(lock); }
}

function launchConfig(options: DashboardLauncherOptions) {
  const previewEnvironment = previewChildEnvironment(options);
  const mode = options.mode ?? "dashboard";
  const profile = options.profile ?? readRuntimeProfile();
  const copySignin = options.copySignin;
  if (copySignin !== undefined && (profile !== "staging" && profile !== "development" || mode !== "dashboard")) {
    throw new Error("copy-signin-profile-refused");
  }
  const frontendOwnerFile = options.frontendOwnerFile ?? join(repositoryRoot, "node_modules", ".cache", "relay-dashboard", profile === "production" ? "frontend-owner" : `frontend-owner-${options.branch?.binding.folder ?? profile}`);
  const writeError = options.writeError ?? ((message: string) => { process.stderr.write(message); });
  return { previewEnvironment, mode, profile, copySignin, frontendOwnerFile, writeError };
}

export function runDevDashboard(options: DashboardLauncherOptions = {}): Promise<number> {
  const config = launchConfig(options);
  const { previewEnvironment, mode, profile, copySignin, frontendOwnerFile, writeError } = config;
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
  const childEnvironment = { ...(previewEnvironment ?? {
    ...process.env, [RUNTIME_PROFILE_ENV]: profile, ...branchEnvironment(options.branch), [PREVIEW_RUNTIME_ENV]: undefined, [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1",
    ...(copySignin === undefined ? {} : { DEBUG: undefined, PWDEBUG: undefined, NODE_DEBUG: undefined }),
  }), [DASHBOARD_LAUNCH_NONCE_ENV]: launchNonce };
  const releasePreview = options.preview === undefined ? () => undefined : reservePreviewFolders(options.preview, launchNonce);
  const signals = options.signals ?? process;
  const session = new DashboardSession({ ...config, launchNonce, webArgs, childEnvironment, releasePreview, signals });
  return session.start(options);
}

type SessionConfig = ReturnType<typeof launchConfig> & {
  launchNonce: string;
  webArgs: readonly string[] | undefined;
  childEnvironment: NodeJS.ProcessEnv;
  releasePreview: () => void;
  signals: EventEmitter;
};

class DashboardSession {
  private readonly config: SessionConfig;
  private readonly managed: Managed[] = [];
  private stopping = false;
  private result = 0;
  private forwardedSignal: NodeJS.Signals | undefined;
  private ready = false;
  private progress: ReturnType<typeof setInterval> | undefined;
  private readonly completion = Promise.withResolvers<number>();
  private readonly onInterrupt = () => this.stop("SIGINT", 0);
  private readonly onTerminate = () => this.stop("SIGTERM", 0);

  constructor(config: SessionConfig) { this.config = config; }

  private stopProgress(): void {
    if (this.progress === undefined) return;
    clearInterval(this.progress);
    this.progress = undefined;
  }

  private completeIfClosed(): void {
    const { signals, mode, frontendOwnerFile, launchNonce, writeError, releasePreview } = this.config;
    if (!this.stopping || !this.managed.every(item => item.closed)) return;
    signals.removeListener("SIGINT", this.onInterrupt);
    signals.removeListener("SIGTERM", this.onTerminate);
    if (mode === "backend" && this.ready) {
      try { if (readFileSync(frontendOwnerFile, "utf8") === launchNonce) unlinkSync(frontendOwnerFile); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          writeError("[dashboard] frontend ownership handoff cleanup failed.\n");
          this.result = 1;
        }
      }
    }
    try { releasePreview(); }
    catch {
      writeError("[dashboard] could not clean up the preview launch directories.\n");
      this.result = 1;
    }
    this.completion.resolve(this.result);
  }

  private stop(signal: NodeJS.Signals, code: number): void {
    if (this.stopping) return;
    this.stopping = true;
    this.result = code;
    this.forwardedSignal = signal;
    this.stopProgress();
    for (const item of this.managed) {
      const { child, closed } = item;
      if (!closed && child.exitCode === null && child.signalCode === null && child.kill(signal)) item.signalSent = signal;
    }
    this.completeIfClosed();
  }

  private launch(name: string, args: readonly string[], ipc = false): ChildProcess {
    const { childEnvironment, writeError } = this.config;
    const child = spawn(process.execPath, args, {
      cwd: repositoryRoot,
      stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      env: childEnvironment,
    });
    const item: Managed = { name, child, closed: false };
    this.managed.push(item);
    child.on("error", (error) => {
      writeError(`[dashboard] could not start ${name}: ${error.message}\n`);
      if (this.stopping) this.result = 1;
      else this.stop("SIGTERM", 1);
    });
    child.on("exit", (code, signal) => {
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
    child.on("close", () => {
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

    if (mode === "web" && webArgs !== undefined) {
      this.ready = true;
      this.launch("web", webArgs);
      return done;
    }
    const backend = this.launch("bff", [...workerExecArgv(["--conditions=development"]), ...(options.preview !== undefined
      ? [fileURLToPath(new URL("../../src/backend/app/bootstrap/preview-dashboard.ts", import.meta.url))] : backendCommand(profile, copySignin))], true);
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
    const { copySignin, webArgs, launchNonce, frontendOwnerFile, writeError } = this.config;
    this.ready = true;
    this.stopProgress();
    if (webArgs !== undefined) {
      this.launch("web", webArgs);
      copySignin?.ready(launchNonce);
    }
    else {
      try {
        mkdirSync(dirname(frontendOwnerFile), { recursive: true });
        const temporary = `${frontendOwnerFile}.${process.pid}.tmp`;
        writeFileSync(temporary, launchNonce, { flag: "wx", mode: 0o600 });
        renameSync(temporary, frontendOwnerFile);
      } catch {
        writeError("[dashboard] frontend ownership handoff failed.\n");
        this.stop("SIGTERM", 1);
      }
    }
  }
}

const PREVIEW_SWITCHES = ["backend-port", "lock-port", "frontend-port", "store-directory"] as const;

export function launchOptionsFromArguments(args: readonly string[], checkout = repositoryRoot): DashboardLauncherOptions {
  const { values } = parseArgs({ args: [...args], options: {
    profile: { type: "string" }, "backend-only": { type: "boolean" }, "web-only": { type: "boolean" },
    "backend-port": { type: "string" }, "lock-port": { type: "string" }, "frontend-port": { type: "string" }, "store-directory": { type: "string" },
  } });
  const mode = values["backend-only"] ? "backend" : values["web-only"] ? "web" : "dashboard";
  if (values.profile === "preview") {
    return { mode, preview: definePreviewRuntime({
      backendPort: launchPort(values["backend-port"]), lockPort: launchPort(values["lock-port"]),
      frontendPort: launchPort(values["frontend-port"]), storeDirectory: values["store-directory"],
    }) };
  }
  if (values.profile !== undefined) throw new TypeError("The checkout branch selects the profile. Start with npm run dashboard.");
  const stray = PREVIEW_SWITCHES.find(name => values[name] !== undefined);
  if (stray !== undefined) throw new PreviewRuntimeRefusedError("launch", `--${stray} requires --profile preview`);
  return { mode, ...resolveCheckoutProfile(checkout) };
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  process.exitCode = await launchDashboard(launchOptionsFromArguments(process.argv.slice(2)));
}
