import { BrowserWindow, dialog } from "electron";
import { DashboardFailedSchema, UNREADABLE_SAVE_QUIT_EFFECT, unreadableSaveMessage } from "../src/models/runtime/dashboard-control.ts";

const LIFECYCLE_TIMEOUT_MS = 5_000;
const MAC_FRAME = { titleBarStyle: "hiddenInset", titleBarOverlay: { height: 56 }, trafficLightPosition: { x: 15, y: 27 }, minWidth: 1024, minHeight: 720 } as const;

interface DashboardWindowOptions {
  readonly show: boolean;
  readonly frame?: Electron.Rectangle;
  readonly origin: () => string | undefined;
  readonly onCredential: (credential: string) => void;
}

export function backendFailureNotice(message: unknown, log: NodeJS.WritableStream): string | undefined {
  const failure = DashboardFailedSchema.safeParse(message).data;
  if (!failure) return undefined;
  if (!/[\r\n]/u.test(failure.reason)) log.write(`backend failed: ${failure.reason}\n`);
  for (const { name, code, message: token, detail } of failure.causes ?? []) {
    log.write(`backend cause: ${[name, code, token, detail].filter(value => value !== undefined).join(" ")}\n`);
  }
  return failure.reason;
}

export function noticePage(title: string, detail: string): string {
  const mac = process.platform === "darwin";
  const escape = (text: string) => text.replace(/[&<>"]/gu, character => `&#${String(character.charCodeAt(0))};`);
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Relay</title>
<body style="font:14px system-ui;margin:${mac ? "68px 40px 40px" : "40px"};max-width:640px">${mac ? '<div style="position:fixed;inset:0 0 auto;height:56px;-webkit-app-region:drag"></div>' : ""}
<h1 style="font-size:18px">${escape(title)}</h1>
<p style="white-space:pre-wrap">${escape(detail)}</p></body>`)}`;
}

export function openDashboardWindow({ show, origin, onCredential, frame }: DashboardWindowOptions): BrowserWindow {
  const window = new BrowserWindow({ width: 1280, height: 800, ...frame, title: "Relay", show, ...(process.platform === "darwin" ? MAC_FRAME : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const outside = (url: string) => {
    const allowed = origin();
    return allowed === undefined || new URL(url).origin !== allowed;
  };
  const guard = (event: Electron.Event, url: string) => { if (outside(url)) event.preventDefault(); };
  window.webContents.on("will-navigate", guard);
  window.webContents.on("will-redirect", guard);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.session.webRequest.onSendHeaders(({ url, requestHeaders }) => {
    if (outside(url)) return;
    const credential = Object.entries(requestHeaders).find(([name]) => name.toLowerCase() === "x-relay-session")?.[1];
    if (credential !== undefined) onCredential(credential);
  });
  return window;
}

export async function countActiveRuns(window: BrowserWindow | undefined, origin: string | undefined, credential: string | undefined): Promise<number | string | undefined> {
  if (window === undefined || window.isDestroyed() || origin === undefined) return undefined;
  const { session } = window.webContents;
  const read = async () => {
    const response = await session.fetch(`${origin}/api/v1/application-lifecycle?quit=1`, { headers: credential === undefined ? {} : { "x-relay-session": credential } });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return undefined;
    if ("unreadableWriteRunId" in body && typeof body.unreadableWriteRunId === "string") return unreadableSaveMessage("quit", body.unreadableWriteRunId);
    return "targets" in body && Array.isArray(body.targets) ? body.targets.length : undefined;
  };
  const stalled = new Promise<undefined>(resolve => { setTimeout(() => { resolve(undefined); }, LIFECYCLE_TIMEOUT_MS).unref(); });
  return await Promise.race([read().catch(() => undefined), stalled]);
}

export async function confirmQuit(window: BrowserWindow | undefined, runs: number | string | undefined): Promise<boolean> {
  if (runs === 0 || window === undefined || window.isDestroyed()) return true;
  if (typeof runs === "string") {
    const { response } = await dialog.showMessageBox(window, { type: "warning", message: runs, detail: UNREADABLE_SAVE_QUIT_EFFECT,
      buttons: ["Quit anyway", "Keep working"], defaultId: 1, cancelId: 1 });
    return response === 0;
  }
  const { response } = await dialog.showMessageBox(window, { type: "question", message: "Quit Relay?",
    detail: runs === undefined ? "Relay cannot tell if a run is in progress. If one is, it stops after its current step."
      : "A run is in progress. It stops after its current step.", buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1 });
  return response !== 1;
}
