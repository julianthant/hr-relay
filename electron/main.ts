import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, dialog } from "electron";
import { z } from "zod";
import { DashboardFailedSchema, DashboardStopSchema, DashboardStoppedSchema } from "../src/models/runtime/dashboard-control.ts";
import { currentGeneration, startPinned } from "../scripts/build/output-lock.ts";

// Electron's Node is too old for the backend, so it runs on a Node 26 sidecar (#1148).
const STOP_TIMEOUT_MS = 5 * 60_000;
const LIFECYCLE_TIMEOUT_MS = 5_000;
const LISTENING = /^dashboard BFF listening on (127\.0\.0\.1:\d+)/u;

const DashboardReadySchema = z.strictObject({ type: z.literal("hrauto-dashboard-ready") });

app.setName("Relay");
if (!app.commandLine.hasSwitch("user-data-dir")) {
  // Default userData would be the production data workspace itself; keep Chromium's files in one subfolder of it.
  const userData = join(app.getPath("appData"), "Relay", "electron");
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  app.setPath("userData", userData);
}

const bootLog = join(app.getPath("userData"), "backend.log");
const mac = app.isPackaged && process.platform === "darwin" ? await import("./update/mac-updater.js") : undefined;
const readinessAddress = mac !== undefined && app.commandLine.hasSwitch(mac.UPDATE_READY_SWITCH)
  ? app.commandLine.getSwitchValue(mac.UPDATE_READY_SWITCH) : undefined;
const updateStartup = app.requestSingleInstanceLock() ? mac?.macUpdateStartup(app.getPath("userData"), readinessAddress) ?? "normal" : "blocked";
let trialBoot = updateStartup === "trial";
let updater: InstanceType<NonNullable<typeof mac>["MacUpdater"]> | undefined;
let window: BrowserWindow | undefined;
let backend: ChildProcess | undefined;
let origin: string | undefined;
// Asking leaves the backend's own exits to report as failures; only a confirmed stop ends the shell with them.
let asking = false;
let stopping = false;
let exiting = false;
// The dashboard keeps its session credential in memory; the shell reuses the one it last sent.
let sessionCredential: string | undefined;

function page(title: string, detail: string): string {
  const escape = (text: string) => text.replace(/[&<>"]/gu, character => `&#${String(character.charCodeAt(0))};`);
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Relay</title>
<body style="font:14px system-ui;margin:40px;max-width:640px"><h1 style="font-size:18px">${escape(title)}</h1>
<p style="white-space:pre-wrap">${escape(detail)}</p></body>`)}`;
}

function showFailure(reason: string): void {
  if (trialBoot) { stopTrial(); return; }
  if (window === undefined || window.isDestroyed()) return;
  void window.loadURL(page("Relay stopped", `${reason}\n\nBoot log: ${bootLog}`));
  window.show();
}

function sidecar(): { node: string; root: string } {
  if (app.isPackaged) {
    const root = realpathSync(join(process.resourcesPath, "relay"));
    return { node: join(process.resourcesPath, "node", "bin", "node"), root };
  }
  // The backend's runtime preflight refuses a node on PATH older than 26.
  return { node: "node", root: join(import.meta.dirname, "..") };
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
  const { node, root } = sidecar();
  const env = app.isPackaged ? (await import("../src/models/config/secrets.ts")).workerBootstrapEnvironment() : undefined;
  // npm run build:backend publishes the generation. In a checkout the shell selects it, starts the sidecar and pins it for both under the build
  // lock, so no build prunes it while either lives; a packaged app's resources are never rebuilt.
  const outdir = join(root, "dist", "backend");
  mkdirSync(app.getPath("userData"), { recursive: true, mode: 0o700 });
  // A failed spawn reports on the next tick, before the handlers below attach; it is replayed once they do.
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
  const { child, pin } = started;
  const unpin = () => { if (pin !== undefined) rmSync(pin, { force: true }); };
  const log = createWriteStream(bootLog, { mode: 0o600 });
  backend = child;
  child.stderr?.pipe(log, { end: false });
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
    failure ??= DashboardFailedSchema.safeParse(message).data?.reason;
  });
  child.once("error", error => {
    // A failed spawn emits no exit, so it must release the backend here or Quit waits on it forever.
    if (child.pid === undefined) { backend = undefined; unpin(); log.end(`${error.message}\n`); }
    else log.write(`${error.message}\n`);
    showFailure(`The backend could not start: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    // The backend leads its own process group; reap whatever it left, after a crash or a stop.
    try { process.kill(-child.pid!, "SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    log.end(`backend exited with code ${String(code)}${signal === null ? "" : ` (${signal})`}\n`);
    backend = undefined;
    unpin();
    // A clean exit nobody asked for is the dashboard's own Quit.
    if (code === 0 && signal === null && receipt !== undefined) { void finishShutdown(receipt.state === "clean"); return; }
    const stopFailed = stopping;
    stopping = false;
    showFailure(failure ?? (stopFailed ? "The backend did not stop cleanly." : ready ? "The backend stopped unexpectedly." : "The backend could not start."));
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
  stopping = true;
  if (child.connected) child.send(DashboardStopSchema.parse({ type: "relay-dashboard-stop" }));
  else child.kill("SIGTERM");
  setTimeout(() => { child.kill("SIGKILL"); }, STOP_TIMEOUT_MS).unref();
}

function stopTrial(): void {
  if (backend === undefined) app.exit(1);
  else if (!stopping) stopBackend(backend);
}

/** The number of active runs, or undefined when the backend cannot say. */
async function activeRuns(): Promise<number | undefined> {
  if (window === undefined || window.isDestroyed() || origin === undefined || sessionCredential === undefined) return undefined;
  const { session } = window.webContents;
  const credential = sessionCredential;
  const read = async () => {
    const response = await session.fetch(`${origin}/api/v1/application-lifecycle`, { headers: { "x-relay-session": credential } });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "targets" in body && Array.isArray(body.targets) ? body.targets.length : undefined;
  };
  const stalled = new Promise<undefined>(resolve => { setTimeout(() => { resolve(undefined); }, LIFECYCLE_TIMEOUT_MS).unref(); });
  return await Promise.race([read().catch(() => undefined), stalled]);
}

async function quit(): Promise<void> {
  if (asking || stopping || exiting) return;
  if (backend === undefined) { await finishShutdown(false); return; }
  asking = true;
  try {
    if (await updater?.tryInstallOnQuit()) { stopping = true; return; }
    const runs = await activeRuns();
    if (runs !== 0 && window !== undefined && !window.isDestroyed()) {
      const { response } = await dialog.showMessageBox(window, { type: "warning",
        message: runs === undefined ? "Relay could not confirm that no run is active." : "A run is in progress.",
        detail: "Quitting stops any active run after its current step.", buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1 });
      if (response === 1) return;
    }
  } finally { asking = false; }
  const child = backend;
  if (child === undefined) { await finishShutdown(false); return; }
  stopBackend(child);
}

async function restartForUpdate(): Promise<void> {
  if (asking || stopping || exiting) return;
  asking = true;
  try { if (await updater?.tryInstallOnQuit()) stopping = true; }
  finally { asking = false; }
}

if (updateStartup === "blocked") app.exit(0);
else {
  if (trialBoot) process.once("SIGTERM", stopTrial);
  app.on("second-instance", () => {
    if (trialBoot || window === undefined || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    app.focus({ steal: true });
    window.focus();
  });
  app.on("before-quit", event => { if (backend !== undefined || updater !== undefined) { event.preventDefault(); void quit(); } });
  app.on("window-all-closed", () => { void quit(); });
  void app.whenReady().then(() => {
    window = new BrowserWindow({ width: 1280, height: 800, title: "Relay", show: !trialBoot,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.on("close", event => { if (backend !== undefined) { event.preventDefault(); void quit(); } });
    const guard = (event: Electron.Event, url: string) => { if (origin === undefined || new URL(url).origin !== origin) event.preventDefault(); };
    window.webContents.on("will-navigate", guard);
    window.webContents.on("will-redirect", guard);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.session.webRequest.onSendHeaders(({ url, requestHeaders }) => {
      if (origin === undefined || new URL(url).origin !== origin) return;
      const credential = Object.entries(requestHeaders).find(([name]) => name.toLowerCase() === "x-relay-session")?.[1];
      if (credential !== undefined && credential !== sessionCredential) {
        sessionCredential = credential;
        updater?.offer();
      }
    });
    void window.loadURL(page("Relay is starting", "This takes a few seconds."));
    startBackend().catch((error: unknown) => { showFailure(error instanceof Error ? error.message : String(error)); });
    if (mac !== undefined) {
      const restored = app.commandLine.hasSwitch(mac.UPDATE_ROLLBACK_SWITCH);
      const interrupted = updateStartup === "interrupted";
      if (interrupted || restored) void dialog.showMessageBox(window, { type: "warning", message: interrupted
        ? `Relay's last update did not finish. Relay ${app.getVersion()} is running.`
        : "Relay restored its previous version because the update did not start." });
      updater = new mac.MacUpdater({ executable: process.execPath, resources: process.resourcesPath, version: app.getVersion(),
        userData: app.getPath("userData"), userDataOverride: app.commandLine.hasSwitch("user-data-dir") ? app.commandLine.getSwitchValue("user-data-dir") : undefined,
        defer: trialBoot || restored || interrupted,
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
}
