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
  ["https://auth.openai.com/api/accounts/authorize?example=1", false],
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

function signInLink() {
  const link = new URL("https://auth.openai.com/api/accounts/authorize");
  link.search = new URLSearchParams({
    client_id: "oaiapp_sample", ext_agent_host_id: "urn:uuid:00000000-0000-4000-8000-000000000001", response_type: "code", redirect_uri: "http://127.0.0.1:45123/auth/callback",
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", resource: "https://api.openai.com/v1",
    state: "s".repeat(43), nonce: "n".repeat(43), code_challenge_method: "S256", code_challenge: "c".repeat(43), prompt: "consent",
  }).toString();
  return link;
}

it.each([
  ["Connect", false, false],
  ["Connect", true, false],
  ["Reopen", false, false],
  ["Reopen", true, false],
  ["Reopen", true, true],
] as const)("hands only the sign-in fields to the Mac browser on %s with plan %s and consent %s", (action, plan, consent) => {
  optionsOn("darwin");
  const link = signInLink();
  if (!plan) link.searchParams.set("scope", "openid profile email");
  if (!consent) link.searchParams.delete("prompt");
  if (action === "Connect") {
    link.searchParams.set("client_id", "dynamic_agent_client");
    link.searchParams.set("agent_name_hint", "Relay");
  }
  const expected = link.href;
  if (action === "Reopen") link.searchParams.set("login_hint", "private");
  expect(electron.register.mock.calls[0][0]({ url: link.href })).toEqual({ action: "deny" });
  link.searchParams.set("login_hint", "private");
  link.searchParams.set("extra", "private");
  expect(electron.register.mock.calls[0][0]({ url: link.href })).toEqual({ action: "deny" });
  expect(electron.openExternal.mock.calls).toEqual([[expected], [expected]]);
});

it.each(["https://example.invalid/auth/callback", "http://127.0.0.1:45123/auth/callback?extra=1", "http://127.0.0.1:65536/auth/callback", "duplicate"])(
  "refuses an unsafe Mac sign-in callback %s", callback => {
    optionsOn("darwin");
    const link = signInLink();
    if (callback === "duplicate") link.searchParams.append("redirect_uri", "http://127.0.0.1:45124/auth/callback");
    else link.searchParams.set("redirect_uri", callback);
    expect(electron.register.mock.calls[0][0]({ url: link.href })).toEqual({ action: "deny" });
    expect(electron.openExternal.mock.calls).toEqual([]);
  },
);
