import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const ORIGIN = "http://127.0.0.1:18003";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const before = new Map(SIGNALS.map(signal => [signal, process.listeners(signal)]));

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (before.get(signal)?.includes(listener) !== true) process.removeListener(signal, listener);
    }
  }
  vi.doUnmock("electron");
  vi.restoreAllMocks();
  vi.resetModules();
});

interface Start {
  address?: string;
  ownData?: boolean;
  isPackaged?: boolean;
  locked?: boolean;
  answers?: readonly boolean[];
  targets?: readonly unknown[];
  readable?: boolean;
  ready?: Promise<undefined>;
}

async function start({ address = ORIGIN, ownData = true, isPackaged = false, locked = false, answers = [true], targets = [], readable = true, ready = Promise.resolve(undefined) }: Start = {}) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged, setName: vi.fn(), exit: vi.fn(), whenReady: vi.fn(() => ready), requestSingleInstanceLock: vi.fn(() => !locked),
    commandLine: { hasSwitch: () => ownData, getSwitchValue: () => address },
  });
  const loadURL = vi.fn(async (_url: string) => undefined);
  const question = vi.fn(async () => ({ response: 1 }));
  const onSendHeaders = vi.fn<(listener: (event: { url: string; requestHeaders: Record<string, string> }) => void) => void>();
  const session = { fetch: vi.fn(async () => ({ ok: readable, json: async () => ({ targets }) })), webRequest: { onSendHeaders } };
  const opened: EventEmitter[] = [];
  class Window extends EventEmitter {
    loadURL = loadURL;
    isDestroyed = () => false;
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), session });
    constructor(readonly options: unknown) {
      super();
      opened.push(this);
    }
  }
  const pending = [...answers];
  const net = { fetch: vi.fn(async () => ({ ok: pending.shift() ?? true })) };
  const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.doMock("electron", () => ({ app, net, BrowserWindow: Window, dialog: { showMessageBox: question } }));
  await import("../../electron/dev-window.js");
  return { app, loadURL, net, onSendHeaders, opened, question, session, written };
}

it.each([
  { title: "no dashboard address", options: { address: "" } },
  { title: "an address outside this computer", options: { address: "https://example.com" } },
  { title: "no user data folder of its own", options: { ownData: false } },
  { title: "the packaged app", options: { isPackaged: true } },
  { title: "a window of the same copy still open", options: { locked: true } },
])("refuses to open with $title", async ({ options }) => {
  const { app, opened, written } = await start(options);
  expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(written).toHaveBeenCalledWith(expect.stringContaining("npm run app"));
  expect(opened).toEqual([]);
});

it("loads the dashboard once its address answers, in a sandboxed window", async () => {
  const { loadURL, net, opened } = await start({ answers: [false, true] });
  await vi.waitFor(() => { expect(loadURL).toHaveBeenLastCalledWith(ORIGIN); });
  expect(net.fetch).toHaveBeenCalledTimes(2);
  expect(loadURL).toHaveBeenCalledTimes(2);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toHaveProperty("options.webPreferences", { contextIsolation: true, nodeIntegration: false, sandbox: true });
});

it.each([
  { targets: [], questions: 0, exits: 1 },
  { targets: [{}], questions: 1, exits: 0 },
])("closing with $targets.length active runs asks $questions times", async ({ targets, questions, exits }) => {
  const { app, loadURL, onSendHeaders, opened, question } = await start({ targets });
  await vi.waitFor(() => { expect(loadURL).toHaveBeenLastCalledWith(ORIGIN); });
  onSendHeaders.mock.calls[0][0]({ url: `${ORIGIN}/api`, requestHeaders: { "X-Relay-Session": "fixture-session" } });
  const preventDefault = vi.fn();
  opened[0].emit("close", { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  await vi.waitFor(() => { expect(question.mock.calls.length + app.exit.mock.calls.length).toBe(1); });
  expect(question).toHaveBeenCalledTimes(questions);
  expect(app.exit).toHaveBeenCalledTimes(exits);
});

it("asks the server without a session, as sample data has none", async () => {
  const { app, loadURL, opened, question, session } = await start();
  await vi.waitFor(() => { expect(loadURL).toHaveBeenLastCalledWith(ORIGIN); });
  opened[0].emit("close", { preventDefault: vi.fn() });
  await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledExactlyOnceWith(0); });
  expect(session.fetch).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/api/v1/application-lifecycle`, { headers: {} });
  expect(question).not.toHaveBeenCalled();
});

it("asks when the server refuses the read", async () => {
  const { app, loadURL, opened, question } = await start({ readable: false });
  await vi.waitFor(() => { expect(loadURL).toHaveBeenLastCalledWith(ORIGIN); });
  opened[0].emit("close", { preventDefault: vi.fn() });
  await vi.waitFor(() => { expect(question).toHaveBeenCalledOnce(); });
  expect(app.exit).not.toHaveBeenCalled();
});

it("closes without a question when the launcher stops it", async () => {
  const ready = Promise.withResolvers<undefined>();
  const { app, question } = await start({ ready: ready.promise });
  const known: readonly unknown[] = before.get("SIGTERM") ?? [];
  const added = () => process.listeners("SIGTERM").filter(listener => !known.includes(listener));
  expect(added(), "Electron replaces a handler registered before it is ready").toEqual([]);
  ready.resolve(undefined);
  await vi.waitFor(() => { expect(added()).toHaveLength(1); });
  added()[0]("SIGTERM");
  expect(app.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(question).not.toHaveBeenCalled();
});
