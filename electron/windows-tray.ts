import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, dialog, Menu, nativeImage, powerSaveBlocker, screen, Tray, type BrowserWindow } from "electron";
import { z } from "zod";

const Bounds = z.strictObject({ x: z.int32(), y: z.int32(), width: z.int32().positive(), height: z.int32().positive() });
const Wake = z.strictObject({ type: z.literal("relay-keep-awake"), needed: z.boolean() });

function placement() {
  return join(app.getPath("userData"), "window-bounds.json");
}

function savedBounds() {
  const path = placement();
  if (!existsSync(path)) return;
  const bounds = Bounds.parse(JSON.parse(readFileSync(path, "utf8")));
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  return { x, y, width, height };
}

export function windowsFrame() {
  try {
    return savedBounds();
  } catch (error) {
    process.stderr.write(`Relay could not restore its window position: ${String(error)}\n`);
    return undefined;
  }
}

async function windowIcon(window: BrowserWindow, path: string) {
  const svg = readFileSync(path).toString("base64");
  const result: unknown = await window.webContents.executeJavaScriptInIsolatedWorld(1, [{ code: `(async () => {
    const image = new Image();
    image.src = "data:image/svg+xml;base64,${svg}";
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    canvas.getContext("2d").drawImage(image, 0, 0, 256, 256);
    return canvas.toDataURL();
  })()` }]);
  const icon = nativeImage.createFromDataURL(z.string().startsWith("data:image/png;base64,").parse(result));
  if (icon.isEmpty()) throw new Error("Relay icon is empty");
  window.setIcon(icon);
  return icon;
}

async function createTray(window: BrowserWindow, path: string, open: () => void, quit: () => void) {
  let tray: Tray | undefined;
  try {
    tray = new Tray(await windowIcon(window, path));
    tray.on("click", open);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: "Open Relay", click: open }, { label: "Quit Relay", click: quit }]));
    return tray;
  } catch (error) {
    tray?.destroy();
    process.stderr.write(`Relay could not open the tray: ${String(error)}\n`);
    return;
  }
}

function sleepBlocker() {
  let id: number | undefined;
  let closed = false;
  function release() {
    if (id === undefined) return;
    if (!powerSaveBlocker.stop(id)) process.stderr.write("Relay could not release its sleep blocker.\n");
    id = undefined;
  }
  function message(value: unknown) {
    const wake = Wake.safeParse(value);
    if (!wake.success || closed) return;
    if (wake.data.needed) id ??= powerSaveBlocker.start("prevent-app-suspension");
    else release();
  }
  function stop() {
    closed = true;
    release();
  }
  function watch(child: ChildProcess, disconnected: () => void) {
    child.on("message", message);
    child.once("disconnect", () => {
      stop();
      disconnected();
    });
  }
  return { watch, stop };
}

export function installWindowsTray(window: BrowserWindow, path: string, quit: () => void, drain: () => void) {
  const power = sleepBlocker();
  let hung = false;
  let ended = false;
  function open() {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (hung) void dialog.showMessageBox({ type: "info", message: "Relay is not responding. Wait for it to respond or use Quit Relay." });
  }
  let tray: Tray | undefined;
  async function initialize() {
    tray = await createTray(window, path, open, () => {
      open();
      quit();
    });
  }
  function save() {
    try {
      writeFileSync(placement(), JSON.stringify(window.getNormalBounds()));
    } catch (error) {
      process.stderr.write(`Relay could not save its window position: ${String(error)}\n`);
    }
  }
  window.on("moved", save);
  window.on("resized", save);
  window.on("unresponsive", () => { hung = true; });
  window.on("responsive", () => { hung = false; });
  window.on("query-session-end", drain);
  window.on("session-end", () => {
    ended = true;
    power.stop();
    drain();
  });
  window.on("close", event => {
    if (ended) return;
    event.preventDefault();
    if (!tray || tray.isDestroyed()) quit();
    else window.hide();
  });
  return { open, initialize, ...power };
}
