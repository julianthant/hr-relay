import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunRecordServiceTestWorld } from "../support/helpers/backend/run-record-service-world.js";
import { interruptedAttempt, interruptedIntent } from "../support/helpers/backend/startup-crash.js";
import { attemptingOwnedWrite } from "../support/helpers/backend/worker-lifetime-world.js";
import { withOperationProof } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { reconcileStartupCrash } from "../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { resumeSystemPausedRuns } from "../../src/backend/runs/lifecycle/run-record-service.js";
import { ownJobs } from "../support/helpers/windows-job-request.js";
import { createKeepAwake } from "../../src/backend/runtime/settings/keep-awake.js";

const folders: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("electron");
  vi.doUnmock("../../electron/backend-launch.js");
  vi.resetModules();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder() {
  const root = mkdtempSync(join(tmpdir(), "relay-shell-"));
  folders.push(root);
  return root;
}

async function shell(problem = "", root = folder()) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, getPath: () => root, whenReady: () => Promise.resolve(), exit: vi.fn(),
  });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), pid: 3456, connected: true, send: vi.fn(), kill: vi.fn(),
  });
  const kill = vi.fn(() => true);
  const start = vi.fn((_display: string) => ({ child, kill, reconcileExit: vi.fn(), wasForced: () => false }));
  const question = vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(async () => ({ response: 0 }));
  const power = { start: vi.fn(() => 0), stop: vi.fn(() => true) };
  const menu: { label: string; click: () => void }[] = [];
  const pending = Promise.withResolvers<string>();
  const tray = Object.assign(new EventEmitter(), { destroy: vi.fn(), isDestroyed: () => problem === "destroyed", setContextMenu: vi.fn() });
  const bounds = { x: 100, y: 75, width: 1100, height: 750 };
  const onSendHeaders = vi.fn<(callback: (event: { url: string; requestHeaders: Record<string, string> }) => void) => void>();
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ targets: [{}] }) }));
  const window = Object.assign(new EventEmitter(), {
    setIcon: vi.fn(), setMenu: vi.fn<(items: { submenu: typeof menu }[]) => void>(), minimize: vi.fn(),
    loadURL: vi.fn((_url: string) => problem === "notice" ? pending.promise.then(() => undefined) : Promise.resolve()),
    isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), hide: vi.fn(), focus: vi.fn(),
    getNormalBounds: () => bounds, webContents: Object.assign(new EventEmitter(), {
      executeJavaScriptInIsolatedWorld: vi.fn(async () => problem === "decode" ? pending.promise : "data:image/png;base64,fixture"),
      setWindowOpenHandler: vi.fn(), session: { fetch, webRequest: { onSendHeaders } },
    }),
  });
  const BrowserWindow = vi.fn(function () { return window; });
  const icon = { isEmpty: () => problem === "empty" };
  vi.doMock("electron", () => ({
    app, BrowserWindow, dialog: { showMessageBox: question, showErrorBox: vi.fn() }, powerSaveBlocker: power,
    nativeImage: { createFromDataURL: () => icon },
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 900 } }),
      getPrimaryDisplay: () => ({ size: { width: 1600, height: 900 } }),
    },
    Tray: class {
      constructor() {
        if (problem === "missing") throw new Error("unavailable");
        return tray;
      }
    },
    Menu: { buildFromTemplate: (items: typeof menu) => {
      if (items[0].label === "Open Relay") menu.push(...items);
      return items;
    } },
  }));
  const iconPath = join(process.cwd(), "src", "dashboard", "surfaces", "shell", "baton-app-icon.svg");
  vi.doMock("../../electron/backend-launch.js", () => ({ prepareWindowsHost: () => ({ start, iconPath, log: new PassThrough(), path: join(root, "backend.log") }) }));
  await import("../../electron/main.js");
  await vi.waitFor(() => {
    expect(start).toHaveBeenCalledExactlyOnceWith("1600x900");
    if (problem === "decode") expect(window.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledOnce();
    if (problem === "" || problem === "unregistered" || problem === "destroyed") expect(tray.setContextMenu).toHaveBeenCalledOnce();
  });
  const event = { preventDefault: vi.fn() };
  function ready() {
    child.stdout.write("dashboard BFF listening on 127.0.0.1:3938\n");
    child.emit("message", { type: "hrauto-dashboard-ready" });
    onSendHeaders.mock.calls[0][0]({ url: "http://127.0.0.1:3938", requestHeaders: { "X-Relay-Session": "fixture" } });
  }
  return { pending, app, child, start, kill, question, power, menu, tray, window, event, ready, fetch, BrowserWindow, icon, bounds };
}

describe.skipIf(process.platform !== "win32")("Windows desktop", () => {
  it("minimizes through repeated closes and restores the same window while starting or hung", async () => {
    const { app, child, start, menu, tray, window, event, question, BrowserWindow, icon } = await shell();
    expect(menu.map(item => item.label)).toEqual(["Open Relay", "Quit Relay"]);
    expect(BrowserWindow).toHaveBeenCalledOnce();
    expect(window.setIcon).toHaveBeenCalledWith(icon);
    window.emit("close", event);
    tray.emit("click");
    window.emit("close", event);
    menu[0].click();
    app.emit("second-instance");
    window.emit("unresponsive");
    app.emit("second-instance");
    expect(window.minimize).toHaveBeenCalledTimes(2);
    expect(window.hide).not.toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(window.restore).toHaveBeenCalledTimes(4);
    expect(window.focus).toHaveBeenCalledTimes(4);
    const notice = z.strictObject({ type: z.literal("info"), message: z.string() }).parse(question.mock.calls[0][0]);
    expect(notice.message).toContain("not responding");
    expect(start).toHaveBeenCalledOnce();
    expect(child.send).not.toHaveBeenCalled();
  });

  it.each(["missing", "empty", "destroyed", "unregistered"])("keeps idle and active runs reachable when the tray is %s", async problem => {
    const { window, question, child, event, ready, fetch, app, tray } = await shell(problem);
    if (problem === "unregistered") expect(tray.isDestroyed()).toBe(false);
    ready();
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ targets: [] }) });
    window.emit("close", event);
    child.emit("message", { type: "relay-keep-awake", needed: true });
    window.emit("close", event);
    await Promise.resolve();
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(window.minimize).toHaveBeenCalledTimes(2);
    expect(window.hide).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(question).not.toHaveBeenCalled();
    expect(child.send).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });

  it.each(["notice", "decode"])("starts without waiting for the %s and ignores a late icon", async problem => {
    vi.useFakeTimers();
    const { window, pending, menu, child, event, app } = await shell(problem);
    expect(window.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(problem === "decode" ? 1 : 0);
    window.emit("close", event);
    expect(window.minimize).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(app.exit).not.toHaveBeenCalled();
    expect(child.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    pending.resolve("data:image/png;base64,late");
    await vi.advanceTimersByTimeAsync(0);
    expect(window.setIcon).not.toHaveBeenCalled();
    expect(menu).toEqual([]);
  });

  it("keeps the window Quit action and respects cancellation without the tray", async () => {
    const { window, child, ready, question } = await shell("missing");
    ready();
    question.mockResolvedValue({ response: 1 });
    const file = window.setMenu.mock.calls[0][0][0];
    expect(file.submenu[0].label).toBe("Quit Relay");
    file.submenu[0].click();
    await vi.waitFor(() => { expect(question).toHaveBeenCalledOnce(); });
    expect(child.send).not.toHaveBeenCalled();
  });

  it("restores normal bounds on the next start", async () => {
    const root = folder();
    const first = await shell("", root);
    first.window.emit("moved");
    first.window.emit("resized");
    vi.resetModules();
    const next = await shell("", root);
    expect(next.BrowserWindow).toHaveBeenCalledWith(expect.objectContaining(first.bounds));
  });

  it("opens the active-run question from the tray and bounds a hung drain", async () => {
    const { app, window, ready, event, menu, child, question, kill, start, power } = await shell();
    child.emit("message", { type: "relay-keep-awake", needed: true });
    ready();
    window.emit("close", event);
    vi.useFakeTimers();
    menu[1].click();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(window.show).toHaveBeenCalled();
    expect(question).toHaveBeenCalledWith(window, expect.objectContaining({
      message: "Quit Relay?", detail: "A run is in progress. It stops after its current step.", buttons: ["Quit", "Cancel"],
    }));
    expect(child.send).toHaveBeenCalledExactlyOnceWith({ type: "relay-dashboard-stop" });
    app.emit("second-instance");
    expect(question).toHaveBeenLastCalledWith({ type: "info", message: "Relay is closing. Open it again once it closes." });
    expect(start).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    event.preventDefault.mockClear();
    window.emit("query-session-end", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    window.emit("query-session-end", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
    expect(power.stop).toHaveBeenCalledExactlyOnceWith(0);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("exit", 1, null);
    expect(decodeURIComponent(String(window.loadURL.mock.lastCall?.[0]))).toContain("did not stop cleanly");
  });

  it("lets sign-out proceed when the backend stop cannot start", async () => {
    const { window, event, child } = await shell();
    using log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    child.send.mockImplementationOnce(() => { throw new Error("private detail"); });
    window.emit("query-session-end", event);
    window.emit("query-session-end", event);
    window.emit("session-end", event);
    expect(log).toHaveBeenCalledExactlyOnceWith("Relay could not start the shutdown drain.\n");
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(child.send).toHaveBeenCalledOnce();
    child.emit("exit", 1, null);
  });

  it("lets session shutdown take over a pending Quit question without a second stop", async () => {
    const { window, event, menu, child, question } = await shell();
    const answer = Promise.withResolvers<{ response: number }>();
    question.mockReturnValue(answer.promise);
    menu[1].click();
    await vi.waitFor(() => { expect(question).toHaveBeenCalledOnce(); });
    window.emit("query-session-end", event);
    answer.resolve({ response: 0 });
    await answer.promise;
    await Promise.resolve();
    expect(child.send).toHaveBeenCalledExactlyOnceWith({ type: "relay-dashboard-stop" });
    child.emit("exit", 1, null);
  });

  it.each(["disconnect", "exit", "session-end", "clean", "idle"])("releases the sleep blocker on %s", async path => {
    const { child, power, window, event, question, kill, app } = await shell();
    const holder = createKeepAwake({ debugEvents: { emit: vi.fn() }, sendWake: message => { child.emit("message", message); } });
    await holder.update(true);
    await holder.update(true);
    expect(power.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
    window.emit("close", event);
    expect(power.stop).not.toHaveBeenCalled();
    if (path === "idle") await holder.stop();
    if (path === "clean") {
      window.emit("query-session-end", event);
      expect(app.exit).not.toHaveBeenCalled();
      child.emit("message", { type: "relay-dashboard-stopped", state: "clean" });
      child.emit("disconnect");
      child.emit("exit", 0, null);
      await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledWith(0); });
    }
    if (path === "session-end") {
      event.preventDefault.mockClear();
      window.emit("query-session-end", event);
      window.emit("query-session-end", event);
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      event.preventDefault.mockClear();
      window.emit("session-end", event);
      window.emit("close", event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(child.send).toHaveBeenCalledExactlyOnceWith({ type: "relay-dashboard-stop" });
      expect(kill).not.toHaveBeenCalled();
      expect(question).not.toHaveBeenCalled();
    }
    if (path === "disconnect" || path === "exit") {
      child.connected = false;
      child.emit(path, 1, null);
      expect(window.show).toHaveBeenCalled();
      expect(decodeURIComponent(String(window.loadURL.mock.lastCall?.[0]))).toContain("Relay stopped");
      expect(child.kill).not.toHaveBeenCalled();
    }
    expect(power.stop).toHaveBeenCalledExactlyOnceWith(0);
    if (path === "disconnect" || path === "session-end") child.emit("exit", 1, null);
    expect(power.stop).toHaveBeenCalledOnce();
  });

  it("keeps an interrupted save parked across startup and Resume without another attempt", async () => {
    const world = createRunRecordServiceTestWorld();
    try {
      const fixture = await withOperationProof(() => world.interruptedFixture({ nativePaths: true, windowsSeed: true }));
      assert.equal(fixture.machine.readProfileRegistry().activeProfileId, fixture.admission.profileBinding.profileId);
      const { database, run, service } = fixture;
      const { runId } = run.envelope;
      const intent = await attemptingOwnedWrite({ database, fence: async input => database.authority.writeIntents.fenceAttempt(input) }, run);
      const attempt = database.authority.writeAttempts.get(intent.currentAttemptId);
      assert.ok(attempt);
      reconcileStartupCrash({ ...fixture, lifecycle: service });
      const recovered = database.authority.runs.get(runId);
      assert.ok(recovered);
      assert.equal(recovered.lifecycle.state, "parked-write");
      resumeSystemPausedRuns(database, service);
      expect(database.authority.runs.get(runId)).toEqual(recovered);
      expect(database.authority.lifecycleJournal.findRunResume(runId)).toBeUndefined();
      expect(database.authority.writeIntents.get(intent.writeIntentId)).toEqual(interruptedIntent(intent, recovered.lifecycle.parkedAt));
      const parked = interruptedAttempt(attempt, recovered.lifecycle.parkedAt);
      expect(database.authority.writeAttempts.get(intent.currentAttemptId)).toEqual(parked);
      expect(database.authority.writeAttempts.listByIntent(intent.writeIntentId)).toEqual([parked]);
    } finally {
      await world.cleanup();
    }
  });

  it("forces only the assigned tree and leaves a separate job alive", async () => {
    const { forceWindowsStop } = await import("../../electron/forced-stop.js");
    const root = folder();
    const jobs = ownJobs();
    try {
      const peer = jobs.start(root, "idle");
      const owned = jobs.start(root, "hung");
      const ready = once(owned.child, "message", { signal: AbortSignal.timeout(10_000) });
      owned.child.send("begin");
      await ready;
      const [parent, descendant] = readFileSync(join(root, "tree"), "utf8").split(",").map(Number);
      assert.equal(parent, owned.child.pid);
      assert.ok(peer.child.pid && process.kill(peer.child.pid, 0) && process.kill(descendant, 0));
      const exited = once(owned.child, "exit", { signal: AbortSignal.timeout(10_000) });
      expect(forceWindowsStop(owned)).toEqual([]);
      await exited;
      await expect.poll(() => {
        try {
          return process.kill(descendant, 0);
        } catch (error) {
          assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
          return false;
        }
      }).toBe(false);
      expect(process.kill(peer.child.pid, 0)).toBe(true);
    } finally {
      await jobs.stop();
    }
  });
});
