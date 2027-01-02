import { createInterface } from "node:readline";
import {
  INCOMPLETE_STOP_NOTICE, LAUNCHER_STOP_MS, reportIncompleteStop, STOP_CHECK_FAILURE, STOP_NOTICE_FAILURE, STOP_RECORD_FAILURE, STOP_TIMEOUT_EXIT,
} from "../../src/backend/app/bootstrap/stop-limit.js";
import { WORKER_EXIT_OBSERVATION_TIMEOUT_MS } from "../../src/backend/runtime/workers/worker-pool.js";
import { backupRefusalMessages } from "../../src/backend/storage/maintenance/windows-backup-custody.js";
import { forceLauncherStop } from "./launcher-stop.js";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { Server } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { backendEntry, isBackendEntrypoint, workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { ignoreClosedStandardOutputs, TERMINAL_CLOSE_SIGNALS } from "../../src/backend/app/host/closed-terminal.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { DashboardFailedSchema, DashboardStopSchema, DashboardStoppedSchema } from "../../src/models/runtime/dashboard-control.js";
import { windowsProgramFilesRoots } from "../../src/models/config/secrets.js";
import { RelayPublicFailure, relayFailureReason } from "./relay-backend.js";
import { bindLauncherLock, closeServer, holdsLauncherBind, profileLauncherPort } from "./launcher-bind.js";
import { openLiveRelay, reopenRelay, requestBroker, withBroker } from "./relay-broker.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
type Phase = "starting" | "stop-pending" | "running" | "stopping" | "stopped";

function launcherLockPort(options: RelayLauncherOptions): number {
  return options.lockPort ?? profileLauncherPort();
}

export async function openRelayWindow(directory: string, port: number = rebuildRuntimeIsolation.backendPort): Promise<void> {
  if (process.platform !== "win32") throw new Error("relay-edge-window-requires-windows");
  const bases = windowsProgramFilesRoots().filter((base): base is string => base !== undefined);
  if (bases.some(base => !isAbsolute(base))) throw new Error("relay-program-files-root-invalid");
  const edge = bases
    .map(base => join(base, "Microsoft", "Edge", "Application", "msedge.exe")).find(path => existsSync(path));
  if (edge === undefined) throw new Error("relay-microsoft-edge-not-found");
  const child = spawn(edge, [`--user-data-dir=${join(directory, "edge")}`, "--no-first-run", `--app=http://127.0.0.1:${port}`],
    { stdio: "ignore", detached: true });
  await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
  child.unref();
}

export interface RelayLauncherOptions {
  readonly directory?: string;
  readonly lockPort?: number;
  readonly bind?: Server;
  readonly backendArguments?: readonly string[];
  readonly prepare?: (bind: Server) => Promise<void>;
  readonly openWindow?: (directory: string) => Promise<void>;
  readonly signals?: EventEmitter;
  readonly write?: (message: string) => void;
  readonly writeError?: (message: string) => void;
}

function controlDirectory(): string { return join(applicationDataWorkspace(), "launcher"); }

export const RELAY_NOT_RUNNING = 3;

export async function startRelay(options: RelayLauncherOptions = {}): Promise<number> {
  const directory = options.directory ?? controlDirectory();
  if (options.bind !== undefined && !holdsLauncherBind(options.bind, launcherLockPort(options))) throw new Error("relay-launcher-bind-unproved");
  const lock = options.bind ?? await bindLauncherLock(launcherLockPort(options));
  if (lock === undefined) { await openLiveRelay(directory); return 0; }
  try { return await new Launcher(directory, options).run(lock); }
  finally { await closeServer(lock); }
}

type Finish = Parameters<Parameters<typeof withBroker>[2]>[0];

function forwardNotices(backend: ReturnType<typeof spawn>, writeError: (message: string) => void) {
  const input = backend.stderr;
  if (!input) return;
  const backups = new Set(Object.values(backupRefusalMessages).map(message => `[dashboard] ${message}`));
  createInterface({ input }).on("line", (line: string) => {
    if (backups.delete(line) || [INCOMPLETE_STOP_NOTICE, STOP_NOTICE_FAILURE, STOP_RECORD_FAILURE, STOP_CHECK_FAILURE].includes(line)) writeError(line);
  });
  backend.once("exit", code => {
    if (input.destroyed) return;
    if (code === STOP_TIMEOUT_EXIT) {
      input.destroy();
      return;
    }
    const drain = setTimeout(() => input.destroy(), WORKER_EXIT_OBSERVATION_TIMEOUT_MS).unref();
    input.once("close", () => clearTimeout(drain));
  });
}

class Launcher {
  private readonly directory: string;
  private readonly options: RelayLauncherOptions;
  private readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
  readonly failures: unknown[] = [];
  private readonly printedFailures = new Set<unknown>();
  private readonly windowFailures: unknown[] = [];
  private readonly readiness = Promise.withResolvers<boolean>();
  private readonly expired = Promise.withResolvers<void>();
  private deadline?: ReturnType<typeof setTimeout>;
  private phase: Phase = "starting";
  private report: z.infer<typeof DashboardStoppedSchema> | undefined;
  private windowOpened: Promise<void> | undefined;
  private child: ReturnType<typeof spawn> | undefined;

  constructor(directory: string, options: RelayLauncherOptions) {
    this.directory = directory;
    this.options = options;
    this.write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
    this.writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  }

  run(bind: Server) {
    return withBroker(this.directory, this, finish => this.start(bind, finish));
  }

  async reopen() {
    if (!await this.readiness.promise || this.phase !== "running") throw new Error("relay-window-not-ready");
    await (this.options.openWindow ?? openRelayWindow)(this.directory);
    if (this.phase !== "running") throw new Error("relay-window-not-ready");
  }

  private boundStop(): void {
    this.deadline ??= setTimeout(() => {
      this.failures.push(new Error("relay-stop-closure-unproved"));
      const child = this.child;
      this.phase = "stopped";
      const target = child ? { workspace: dirname(this.directory) } : { marker: join(this.directory, "stop-incomplete") };
      void forceLauncherStop(child ? [child] : [], child, target, this.writeError).finally(() => {
        this.readiness.resolve(false);
        this.expired.resolve();
      });
    }, LAUNCHER_STOP_MS);
  }

  readonly stop = (): void => {
    if (this.phase === "stopped") return;
    this.boundStop();
    if (this.phase === "starting") {
      this.phase = "stop-pending";
      this.write("Relay is still starting; stop is queued.");
      return;
    }
    if (this.phase !== "running") return;
    this.phase = "stopping";
    if (this.child === undefined || !this.child.connected) {
      this.failures.push(new Error("relay-backend-ipc-disconnected"));
      return;
    }
    this.child.send(DashboardStopSchema.parse({ type: "relay-dashboard-stop" }), error => { if (error !== null) this.failures.push(error); });
    this.write("Relay is stopping; waiting for active work to drain.");
  };

  private async start(bind: Server, finish: Finish) {
    const signals = this.options.signals ?? process;
    signals.on("SIGINT", this.stop);
    signals.on("SIGTERM", this.stop);
    ignoreClosedStandardOutputs();
    for (const signal of TERMINAL_CLOSE_SIGNALS) signals.on(signal, this.stop);
    try {
      reportIncompleteStop(join(this.directory, "stop-incomplete"), this.writeError);
      await Promise.race([this.options.prepare?.(bind), this.expired.promise]);
      if (this.phase === "stopped") return this.finish({ code: null, signal: null }, finish);
      this.child = spawn(process.execPath, this.options.backendArguments
        ?? [...workerExecArgv(), fileURLToPath(backendEntry(new URL("./relay-backend.js", import.meta.url)))],
        { cwd: repositoryRoot, stdio: ["ignore", "ignore", "pipe", "ipc"], detached: process.platform === "win32", windowsHide: true });
      const backend = this.child;
      forwardNotices(backend, this.writeError);
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        backend.once("error", error => { this.failures.push(error); });
        backend.once("close", (code, signal) => {
          this.phase = "stopped";
          this.readiness.resolve(false);
          resolve({ code, signal });
        });
      });
      backend.on("message", (message: unknown) => this.message(message));
      const exit = await Promise.race([closed, this.expired.promise.then(() => ({ code: null, signal: null }))]);
      await Promise.race([this.windowOpened, this.expired.promise]);
      return this.finish(exit, finish);
    } finally {
      this.child?.stderr?.destroy();
      clearTimeout(this.deadline);
      signals.removeListener("SIGINT", this.stop);
      signals.removeListener("SIGTERM", this.stop);
      for (const signal of TERMINAL_CLOSE_SIGNALS) signals.removeListener(signal, this.stop);
    }
  }

  private message(message: unknown) {
    if (this.phase === "stopped") return;
    const failed = DashboardFailedSchema.safeParse(message);
    if (failed.success) {
      this.boundStop();
      this.readiness.resolve(false);
      this.phase = "stopping";
      const failure = new RelayPublicFailure(failed.data.reason);
      this.failures.push(failure);
      this.printedFailures.add(failure);
      this.writeError(failed.data.reason);
      return;
    }
    const stopped = DashboardStoppedSchema.safeParse(message);
    if (stopped.success) {
      this.boundStop();
      if (this.phase === "starting" || this.phase === "stop-pending") this.failures.push(new Error("relay-backend-stopped-before-readiness"));
      if (this.report !== undefined) this.failures.push(new Error("relay-backend-duplicate-stop-report"));
      this.report = stopped.data;
      return;
    }
    if (!z.strictObject({ type: z.literal("hrauto-dashboard-ready") }).safeParse(message).success) return;
    const pending = this.phase === "stop-pending";
    if (this.phase !== "starting" && !pending) return;
    this.phase = "running";
    this.readiness.resolve(true);
    if (pending) {
      clearTimeout(this.deadline);
      this.deadline = undefined;
      this.stop();
      return;
    }
    this.windowOpened = Promise.resolve().then(() => (this.options.openWindow ?? openRelayWindow)(this.directory)).then(() => { this.write("Relay is ready. Use relay.cmd stop to shut down."); }, error => {
      this.windowFailures.push(error);
      this.writeError(`Relay window could not open: ${relayFailureReason(error)}`);
      this.stop();
    });
  }

  private finish(exit: { code: number | null; signal: NodeJS.Signals | null }, finish: Finish) {
    const { report, failures, windowFailures } = this;
    if (exit.code !== 0 || exit.signal !== null) failures.push(new RelayPublicFailure(`The backend exited with code ${String(exit.code)}${exit.signal === null ? "" : ` (${exit.signal})`}.`));
    if (report === undefined) failures.push(new RelayPublicFailure("The backend did not provide a verified shutdown receipt."));
    const clean = exit.code === 0 && exit.signal === null && report !== undefined && failures.length === 0;
    const code = clean && windowFailures.length === 0 ? 0 : 1;
    finish(clean && report !== undefined ? report : { type: "relay-launcher-failed", reason: "Relay did not prove a clean backend stop. Preserve its state and output." });
    this.printResult(clean);
    return code;
  }

  private printResult(clean: boolean) {
    const { report, failures, windowFailures, printedFailures, write, writeError } = this;
    for (const failure of failures) if (!printedFailures.has(failure)) writeError(relayFailureReason(failure));
    if (clean) write(windowFailures.length > 0 ? "Relay backend stopped cleanly; the app window could not open."
      : report?.state === "backup-unavailable" ? "Relay stopped. Windows backups are unavailable." : "Relay stopped.");
    else writeError("Relay did not complete a verified clean stop. Preserve its state and output.");
  }
}

export async function stopRelay(directory = controlDirectory()): Promise<z.infer<typeof DashboardStoppedSchema>> {
  const result = await requestBroker(directory, "stop");
  if (result.type !== "relay-dashboard-stopped") throw new Error("relay-stop-closure-unproved");
  return result;
}

function isReopen(args: readonly string[]) {
  const reopen = args[0] === "reopen";
  const command = reopen ? args.slice(1) : args;
  if (command.length > 1 || command[0] !== undefined && !(reopen ? ["start"] : ["start", "serve", "stop"]).includes(command[0])) throw new Error("relay-invalid-command");
  return reopen;
}

export async function runRelayCommand(args: readonly string[] = process.argv.slice(2), options: RelayLauncherOptions = {}): Promise<number> {
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  try {
    if (isReopen(args)) return await reopenRelay(options.directory ?? controlDirectory()) ? 0 : RELAY_NOT_RUNNING;
    if (args[0] === "serve") return await startRelay({ openWindow: async () => { write(`Relay is serving http://127.0.0.1:${String(rebuildRuntimeIsolation.backendPort)}.`); }, ...options });
    if (args[0] !== "stop") return await startRelay(options);
    write("Relay is stopping; waiting for active work to drain.");
    const result = await stopRelay(options.directory);
    write(result.state === "backup-unavailable" ? "Relay stopped. Windows backups are unavailable." : "Relay stopped.");
    return 0;
  } catch (error) {
    (options.writeError ?? (message => { process.stderr.write(`${message}\n`); }))(relayFailureReason(error));
    return 1;
  }
}

if (isBackendEntrypoint(import.meta.url)) {
  process.exitCode = await runRelayCommand();
}
