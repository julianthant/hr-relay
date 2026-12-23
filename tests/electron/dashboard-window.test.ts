import { afterEach, expect, it, vi } from "vitest";
import { openDashboardWindow } from "../../electron/dashboard-window.ts";

const { platform } = process;
const electron = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock("electron", () => ({
  dialog: {},
  BrowserWindow: class {
    webContents = { on: () => undefined, setWindowOpenHandler: () => undefined, session: { webRequest: { onSendHeaders: () => undefined } } };
    on = () => undefined;
    constructor(options: unknown) { electron.options.push(options); }
  },
}));

afterEach(() => {
  electron.options.length = 0;
  Object.defineProperty(process, "platform", { value: platform });
});

function optionsOn(name: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: name });
  openDashboardWindow({ show: false, origin: () => undefined, onCredential: () => undefined });
  return electron.options.at(-1);
}

it("hides the title bar on a Mac and keeps the window buttons in the page's row", () => {
  expect(optionsOn("darwin")).toMatchObject({ titleBarStyle: "hiddenInset", titleBarOverlay: { height: 56 }, trafficLightPosition: { x: 15, y: 27 } });
});

it("keeps the system title bar and the sandbox on Windows", () => {
  const options = optionsOn("win32");
  expect(options).not.toHaveProperty("titleBarStyle");
  expect(options).toMatchObject({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
});
