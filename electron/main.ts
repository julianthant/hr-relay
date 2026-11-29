import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, dialog } from "electron";
import { z } from "zod";
import { DashboardFailedSchema, DashboardStopSchema, DashboardStoppedSchema } from "../src/models/runtime/dashboard-control.ts";

// Electron's Node is too old for the backend, so it runs on a Node 26 sidecar (#1148).
const STOP_TIMEOUT_MS = 5 * 60_000;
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
let window: BrowserWindow | undefined;
let backend: ChildProcess | undefined;
let origin: string | undefined;
let quitting = false;

function page(title: string, detail: string): string {
  const escape = (text: string) => text.replace(/[&<>"]/gu, character => `&#${String(character.charCodeAt(0))};`);
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Relay</title>
<body style="font:14px system-ui;margin:40px;max-width:640px"><h1 style="font-size:18px">${escape(title)}</h1>
<p style="white-space:pre-wrap">${escape(detail)}</p></body>`)}`;
}

function showFailure(reason: string): void {
  if (window === undefined || window.isDestroyed()) return;
  void window.loadURL(page("Relay stopped", `${reason}\n\nBoot log: ${bootLog}`));
  window.show();
}

function sidecar(): { node: string; root: string } {
  if (app.isPackaged) return { node: join(process.resourcesPath, "node", "bin", "node"), root: join(process.resourcesPath, "relay") };
  const node = process.env.npm_node_execpath;
  if (node === undefined) throw new Error("Start Relay with npm run app so it can find Node 26.");
  return { node, root: join(import.meta.dirname, "..") };
}

function startBackend(): void {
  const { node, root } = sidecar();
  mkdirSync(app.getPath("userData"), { recursive: true, mode: 0o700 });
  const log = createWriteStream(bootLog, { mode: 0o600 });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(node, ["--import", "tsx", join(root, "scripts", "dev", "relay-backend.ts")],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  backend = child;
  child.stderr?.pipe(log, { end: false });
  let address: string | undefined;
  let ready = false;
  let receipt: z.infer<typeof DashboardStoppedSchema> | undefined;
  let failure: string | undefined;
  const open = () => {
    if (address === undefined || !ready || origin !== undefined || window === undefined) return;
    origin = `http://${address}`;
    void window.loadURL(origin);
  };
  createInterface({ input: child.stdout! }).on("line", line => {
    log.write(`${line}\n`);
    address ??= LISTENING.exec(line)?.[1];
    open();
  });
  child.on("message", (message: unknown) => {
    if (DashboardReadySchema.safeParse(message).success) { ready = true; open(); }
    receipt ??= DashboardStoppedSchema.safeParse(message).data;
    failure ??= DashboardFailedSchema.safeParse(message).data?.reason;
  });
  child.once("error", error => { log.write(`${error.message}\n`); showFailure(`The backend could not start: ${error.message}`); });
  child.once("exit", (code, signal) => {
    log.end(`backend exited with code ${String(code)}${signal === null ? "" : ` (${signal})`}\n`);
    backend = undefined;
    const clean = code === 0 && signal === null && receipt !== undefined;
    // A clean exit nobody asked for is the dashboard's own Quit.
    if (quitting || clean) { app.exit(clean ? 0 : 1); return; }
    showFailure(failure ?? (ready ? "The backend stopped unexpectedly." : "The backend could not start."));
  });
}

async function activeRuns(): Promise<number> {
  if (window === undefined || window.isDestroyed() || origin === undefined || !window.webContents.getURL().startsWith(origin)) return 0;
  // shortcut: a signed-out or refused read counts as no active run, since the stop still drains; ask the backend once it says why.
  return await window.webContents.executeJavaScript(
    `fetch("/api/v1/application-lifecycle").then(r => r.ok ? r.json() : { targets: [] }).then(l => l.targets.length, () => 0)`) as number;
}

async function quit(): Promise<void> {
  if (quitting) return;
  if (backend === undefined) { app.exit(0); return; }
  quitting = true;
  try {
    if (await activeRuns() > 0) {
      const { response } = await dialog.showMessageBox(window!, { type: "warning", message: "A run is in progress.",
        detail: "Quitting stops the run. Relay finishes the current step first.", buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1 });
      if (response === 1) { quitting = false; return; }
    }
  } catch { /* the window or backend went away mid-question; stop anyway */ }
  const child = backend;
  if (child === undefined) { app.exit(0); return; }
  if (child.connected) child.send(DashboardStopSchema.parse({ type: "relay-dashboard-stop" }));
  else child.kill("SIGTERM");
  setTimeout(() => { child.kill("SIGKILL"); }, STOP_TIMEOUT_MS).unref();
}

if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on("second-instance", () => {
    if (window === undefined || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.on("before-quit", event => { if (backend !== undefined) { event.preventDefault(); void quit(); } });
  app.on("window-all-closed", () => { void quit(); });
  void app.whenReady().then(() => {
    window = new BrowserWindow({ width: 1280, height: 800, title: "Relay",
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.on("close", event => { if (backend !== undefined) { event.preventDefault(); void quit(); } });
    const guard = (event: Electron.Event, url: string) => { if (origin === undefined || new URL(url).origin !== origin) event.preventDefault(); };
    window.webContents.on("will-navigate", guard);
    window.webContents.on("will-redirect", guard);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    void window.loadURL(page("Relay is starting", "This takes a few seconds."));
    try { startBackend(); }
    catch (error) { showFailure(error instanceof Error ? error.message : String(error)); }
  });
}
