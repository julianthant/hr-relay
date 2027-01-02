import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { app, dialog, type BrowserWindow } from "electron";
import { z } from "zod";
import { DashboardStopSchema, DashboardStoppedSchema } from "../src/models/runtime/dashboard-control.ts";
import { currentGeneration, startPinned } from "../scripts/build/output-lock.ts";
import { forceStop, forceWindowsStop, reconcileBackendExit } from "./forced-stop.ts";
import { backendFailureNotice, confirmQuit, countActiveRuns, noticePage, openDashboardWindow } from "./dashboard-window.ts";

const STOP_TIMEOUT_MS = 5 * 60_000;
const LISTENING = /^dashboard BFF listening on (127\.0\.0\.1:\d+)/u;
const DashboardReadySchema = z.strictObject({ type: z.literal("hrauto-dashboard-ready") });
const CHECKOUT_PROFILE = /^(?:staging|development|branch:.+)$/u;
const windows = app.isPackaged && process.platform === "win32";
const installedData = windows ? undefined : join(app.getPath("appData"), "Relay", "electron");
const refused = !app.isPackaged && !(CHECKOUT_PROFILE.test(process.env.RELAY_RUNTIME_PROFILE ?? "") && hasOwnData());
if (!windows) app.setName("Relay");

function startupFailure(error: unknown): "failed" {
  dialog.showErrorBox("Relay stopped", error instanceof Error ? error.message : String(error));
  app.exit(1);
  return "failed";
}

const host = windows ? await import("./backend-launch.ts").then(({ prepareWindowsHost }) => prepareWindowsHost(app)).catch(startupFailure) : undefined;
const windowsBackend = typeof host === "object" ? host : undefined;
if (installedData !== undefined && app.isPackaged && !app.commandLine.hasSwitch("user-data-dir")) {
  mkdirSync(installedData, { recursive: true, mode: 0o700 });
  app.setPath("userData", installedData);
}
const bootLog = windows ? windowsBackend?.path : join(app.getPath("userData"), "backend.log");
const mac = app.isPackaged && process.platform === "darwin" ? await import("./update/mac-updater.js") : undefined;
const readinessAddress = mac !== undefined && app.commandLine.hasSwitch(mac.UPDATE_READY_SWITCH)
  ? app.commandLine.getSwitchValue(mac.UPDATE_READY_SWITCH) : undefined;
const updateStartup = refused ? "refused" : claimStartup();
let trialBoot = updateStartup === "trial";
let updater: InstanceType<NonNullable<typeof mac>["MacUpdater"]> | undefined;
let window: BrowserWindow | undefined;
let backend: ChildProcess | undefined;
let desktop: ReturnType<typeof import("./windows-tray.ts").installWindowsTray> | undefined;
let job: ReturnType<NonNullable<typeof windowsBackend>["start"]> | undefined;
let origin: string | undefined;
let asking = false;
let stopping = false;
let forceTimer: NodeJS.Timeout | undefined;
let closureFailures: ReturnType<typeof forceStop> = [];
let exiting = false;
let sessionCredential: string | undefined;

function hasOwnData(): boolean {
  const folder = app.commandLine.getSwitchValue("user-data-dir");
  return folder !== "" && resolve(folder) !== installedData;
}

function claimStartup() {
  if (host !== undefined) return typeof host === "string" ? host : "normal";
  if (!app.requestSingleInstanceLock()) return "blocked";
  return mac?.macUpdateStartup(app.getPath("userData"), readinessAddress) ?? "normal";
}

function showFailure(reason: string): void {
  if (trialBoot) { stopTrial(); return; }
  if (window === undefined || window.isDestroyed()) return;
  void window.loadURL(noticePage("Relay stopped", `${reason}\n\nBoot log: ${bootLog}`));
  window.show();
}

function showBackupNotice(line: string): void {
  if (line === "The last stop did not finish." && origin === undefined && window && !window.isDestroyed()) void window.loadURL(noticePage("Relay is starting", line));
  if (origin !== undefined || window === undefined || window.isDestroyed() || !line.startsWith("[dashboard] finishing the last quit-time backup")) return;
  void window.loadURL(noticePage("Relay is saving a backup", "The last quit did not finish its backup. Relay opens when the backup is done."));
}

function sidecar() {
  return app.isPackaged ? { node: join(process.resourcesPath, "node", "bin", "node"), root: realpathSync(join(process.resourcesPath, "relay")) } : { node: "node", root: join(import.meta.dirname, "..") };
}

function quitInstead(event: { preventDefault(): void }): void {
  event.preventDefault();
  void quit();
}

function openBackendWindow(address: string | undefined, ready: boolean): void {
  if (address === undefined || !ready || origin !== undefined || window === undefined) return;
  origin = `http://${address}`;
  const loaded = window.loadURL(origin);
  if (trialBoot && mac !== undefined && readinessAddress !== undefined) {
    void loaded.then(async () => {
      if (stopping) return;
      await mac.reportMacUpdateReady(readinessAddress, app.getVersion());
      if (stopping) return;
      trialBoot = false;
      process.removeListener("SIGTERM", stopTrial);
      window?.show();
      updater?.check();
    }).catch(() => { stopTrial(); });
  }
}

async function startBackend(): Promise<void> {
  if (windowsBackend !== undefined) {
    job = windowsBackend.start((await import("./windows-tray.ts")).primaryDisplaySize());
    watchBackend(job.child, undefined, undefined);
    return;
  }
  const { node, root } = sidecar();
  const env = app.isPackaged ? (await import("../src/models/config/secrets.ts")).workerBootstrapEnvironment() : undefined;
  const outdir = join(root, "dist", "backend");
  mkdirSync(app.getPath("userData"), { recursive: true, mode: 0o700 });
  let spawnError: Error | undefined;
  const start = (generation: string) => {
    const spawned = spawn(node, [join(generation, "relay-backend.js")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: true });
    spawned.once("error", error => { spawnError ??= error; });
    return spawned;
  };
  const generation = currentGeneration(outdir);
  const started = generation === undefined ? undefined
    : app.isPackaged ? { child: start(generation), pin: undefined } : await startPinned(outdir, start);
  if (started === undefined) {
    showFailure(app.isPackaged ? "The installed app is missing its backend." : "The backend is not built. Run npm run build:backend, then start Relay again.");
    return;
  }
  watchBackend(started.child, started.pin, spawnError);
}

function watchBackend(child: ChildProcess, pin: string | undefined, spawnError: Error | undefined) {
  const unpin = () => { if (pin !== undefined) rmSync(pin, { force: true }); };
  const log = windowsBackend?.log ?? createWriteStream(bootLog!, { mode: 0o600 });
  backend = child;
  child.stderr?.pipe(log, { end: false });
  if (child.stderr) createInterface({ input: child.stderr }).on("line", showBackupNotice);
  let address: string | undefined;
  let ready = false;
  let receipt: z.infer<typeof DashboardStoppedSchema> | undefined;
  let failure: string | undefined;
  createInterface({ input: child.stdout! }).on("line", line => {
    log.write(`${line}\n`);
    address ??= LISTENING.exec(line)?.[1];
    openBackendWindow(address, ready);
  });
  child.on("message", (message: unknown) => {
    if (DashboardReadySchema.safeParse(message).success) { ready = true; openBackendWindow(address, ready); }
    receipt ??= DashboardStoppedSchema.safeParse(message).data;
    failure ??= backendFailureNotice(message, log);
  });
  desktop?.watch(child, () => {
    if (receipt || backend !== child) return;
    stopBackend(child);
    showFailure("The backend control channel disconnected.");
  });
  child.once("error", error => {
    if (child.pid === undefined) { backend = undefined; unpin(); }
    if (child.pid === undefined) log.end("backend spawn failed\n");
    else log.write("backend process error\n");
    showFailure(`The backend could not start: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    clearTimeout(forceTimer);
    desktop?.stop();
    const cleanupFailure = reconcileBackendExit(child, job);
    for (const failure of closureFailures) log.write(`${JSON.stringify(failure)}\n`);
    log.write(`backend exited with code ${String(code)}${signal === null ? "" : ` (${signal})`}\n`);
    child.once("close", () => { log.end(); });
    backend = undefined;
    unpin();
    if (code === 0 && signal === null && receipt !== undefined && cleanupFailure === undefined && (!job || !job.wasForced())) {
      void finishShutdown(receipt.state === "clean");
      return;
    }
    const stopFailed = stopping;
    stopping = false;
    showFailure(cleanupFailure ?? failure ?? (stopFailed ? "The backend did not stop cleanly." : ready ? "The backend stopped unexpectedly." : "The backend could not start."));
  });
  if (spawnError !== undefined) child.emit("error", spawnError);
}

async function finishShutdown(clean: boolean): Promise<void> {
  if (exiting) return;
  exiting = true;
  try { await updater?.finishShutdown(clean); }
  catch (error) { await updater?.report(error); }
  finally { app.exit(trialBoot ? 1 : 0); }
}

function stopBackend(child: ChildProcess): void {
  if (stopping) return;
  stopping = true;
  if (child.connected) child.send(DashboardStopSchema.parse({ type: "relay-dashboard-stop" }));
  else if (!windows) child.kill("SIGTERM");
  forceTimer = setTimeout(() => {
    if (backend !== child) return;
    desktop?.stop();
    closureFailures = job ? forceWindowsStop(job) : forceStop(child);
  }, STOP_TIMEOUT_MS).unref();
}

function stopTrial(): void {
  if (backend === undefined) app.exit(1);
  else stopBackend(backend);
}

async function activeRuns(): Promise<number | string | undefined> {
  if (sessionCredential === undefined) return undefined;
  return await countActiveRuns(window, origin, sessionCredential);
}

async function quit(): Promise<void> {
  if (asking || stopping || exiting) return;
  if (backend === undefined) { await finishShutdown(false); return; }
  asking = true;
  try {
    if (await updater?.tryInstallOnQuit()) { stopping = true; return; }
    if (!await confirmQuit(window, await activeRuns())) return;
  } finally { asking = false; }
  const child = backend;
  if (child === undefined) { await finishShutdown(false); return; }
  stopBackend(child);
}

function reportUpdateRecovery(target: BrowserWindow, restored: boolean): boolean {
  const interrupted = updateStartup === "interrupted";
  if (interrupted || restored) void dialog.showMessageBox(target, { type: "warning", message: interrupted
    ? `Relay's last update did not finish. Relay ${app.getVersion()} is running.`
    : "Relay restored its previous version because the update did not start." });
  return restored || interrupted;
}

async function restartForUpdate(): Promise<void> {
  if (asking || stopping || exiting) return;
  asking = true;
  try { if (await updater?.tryInstallOnQuit()) stopping = true; }
  finally { asking = false; }
}

if (updateStartup === "refused") {
  process.stderr.write("A checkout never opens the installed Relay's data. Start this checkout's window with npm run app.\n");
  app.exit(1);
} else if (updateStartup === "blocked") app.exit(0);
else if (updateStartup !== "failed") {
  app.on("second-instance", () => {
    if (windows && (stopping || exiting)) {
      void dialog.showMessageBox({ type: "info", message: "Relay is closing. Open it again once it closes." });
      return;
    }
    if (desktop) return desktop.open();
    if (trialBoot || window === undefined || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    app.focus({ steal: true });
    window.focus();
  });
  app.on("before-quit", event => { if (backend !== undefined || updater !== undefined) quitInstead(event); });
  app.on("window-all-closed", () => { void quit(); });
  const opening = app.whenReady().then(async () => {
    if (trialBoot) process.on("SIGTERM", stopTrial);
    const shell = windowsBackend && await import("./windows-tray.ts");
    window = openDashboardWindow({ frame: shell?.windowsFrame(), show: !trialBoot, origin: () => origin, onCredential: credential => {
      if (credential === sessionCredential) return;
      sessionCredential = credential;
      updater?.offer();
    } });
    if (windowsBackend && shell) desktop = shell.installWindowsTray(window, windowsBackend.iconPath, () => { void quit(); }, () => {
      if (backend) stopBackend(backend);
      else void quit();
    });
    else window.on("close", event => { if (backend !== undefined) quitInstead(event); });
    const starting = window.loadURL(noticePage("Relay is starting", "This takes a few seconds."));
    if (desktop) void desktop.initialize(starting);
    if (windows && exiting) return;
    startBackend().catch((error: unknown) => { showFailure(error instanceof Error ? error.message : String(error)); });
    if (mac !== undefined) {
      const recovered = reportUpdateRecovery(window, app.commandLine.hasSwitch(mac.UPDATE_ROLLBACK_SWITCH));
      updater = new mac.MacUpdater({ executable: process.execPath, resources: process.resourcesPath, version: app.getVersion(),
        userData: app.getPath("userData"), userDataOverride: app.commandLine.hasSwitch("user-data-dir") ? app.commandLine.getSwitchValue("user-data-dir") : undefined,
        defer: trialBoot || recovered,
        canOffer: async () => !asking && !stopping && !exiting && await activeRuns() === 0,
        confirmRestart: async version => {
          if (window === undefined || window.isDestroyed() || asking || stopping || exiting) return false;
          const { response } = await dialog.showMessageBox(window, { type: "info", message: `Relay ${version} is ready to install.`,
            detail: "Relay can restart now or install the update the next time you quit with no active runs.",
            buttons: ["Restart now", "Later"], defaultId: 1, cancelId: 1 });
          return response === 0;
        },
        onLocationError(message) { if (window !== undefined && !window.isDestroyed()) void dialog.showMessageBox(window, { type: "warning", message }); },
        requestRestart: restartForUpdate,
        authorizeIdleQuit: async () => origin !== undefined && sessionCredential !== undefined
          && await mac.requestIdleMacQuit({ origin, credential: sessionCredential }),
      });
    }
  });
  if (windowsBackend) {
    windowsBackend.log.on("error", error => { showFailure(error.message); });
    void opening.catch((error: unknown) => {
      windowsBackend.log.destroy();
      startupFailure(error);
    });
  }
}
