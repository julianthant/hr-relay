import { afterEach, expect, it, vi } from "vitest";
import { noticePage, openDashboardWindow } from "../../electron/dashboard-window.ts";

const { platform } = process;
const electron = vi.hoisted(() => ({ options: [] as unknown[], openExternal: vi.fn(async (_url: string) => undefined),
  register: vi.fn<(handler: (details: { url: string }) => { action: string }) => void>() }));
vi.mock("electron", () => ({
  dialog: {}, shell: { openExternal: electron.openExternal },
  BrowserWindow: class {
    webContents = { on: () => undefined, setWindowOpenHandler: electron.register, session: { webRequest: { onSendHeaders: () => undefined } } };
    on = () => undefined;
    constructor(options: unknown) { electron.options.push(options); }
  },
}));

afterEach(() => {
  electron.options.length = 0;
  vi.clearAllMocks();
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

it("never lets the Mac window become smaller than the dashboard, and keeps the sandbox", () => {
  expect(optionsOn("darwin")).toMatchObject({ minWidth: 1024, minHeight: 720, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
});

it("keeps the system title bar and the sandbox on Windows", () => {
  const options = optionsOn("win32");
  expect(options).not.toHaveProperty("titleBarStyle");
  expect(options).toMatchObject({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
});

it.each([["darwin", true], ["win32", false]] as const)("leaves room for the window buttons on a notice page on %s: %s", (name, room) => {
  Object.defineProperty(process, "platform", { value: name });
  const page = decodeURIComponent(noticePage("Relay is starting", "This takes a few seconds."));
  expect(page.includes("-webkit-app-region:drag")).toBe(room);
  expect(page.includes(room ? "margin:68px 40px 40px;" : "margin:40px;")).toBe(true);
});

it.each([
  ["https://chatgpt.com/settings/usage", true],
  ["https://auth.openai.com/api/accounts/authorize?example=1", true],
  ["https://sharepoint.com/docs", true],
  ["https://sharepoint.com.invalid/docs", false],
  ["https://chatgpt.com/elsewhere", false],
  ["http://sharepoint.com/docs", false],
  ["about:blank", false],
  ["file:///example", false],
  ["invalid", false],
] as const)("keeps new windows denied and handles the Mac link %s", (url, allowed) => {
  optionsOn("darwin");
  const handler = electron.register.mock.calls[0][0];
  expect(handler({ url })).toEqual({ action: "deny" });
  const expected: string[][] = allowed ? [[url]] : [];
  if (URL.canParse(url)) {
    const child = new URL(url);
    if (child.hostname) {
      child.hostname = `example.${child.hostname}`;
      expect(handler({ url: child.href })).toEqual({ action: "deny" });
      if (allowed && child.hostname.endsWith(".sharepoint.com")) expected.push([child.href]);
    }
  }
  expect(electron.openExternal.mock.calls).toEqual(expected);
});
