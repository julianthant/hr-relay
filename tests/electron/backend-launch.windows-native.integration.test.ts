import { EventEmitter, once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { prepareWindowsBackend } from "../../electron/backend-launch.js";
import { DashboardStoppedSchema } from "../../src/models/runtime/dashboard-control.js";

const ReadySchema = z.strictObject({
  type: z.literal("hrauto-dashboard-ready"),
  workspace: z.string(),
  node: z.string(),
  root: z.string(),
  entry: z.string(),
  inheritedBuild: z.boolean(),
  workerBuild: z.boolean(),
  display: z.string(),
});

const folders: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock("electron");
  vi.doUnmock("../../electron/backend-launch.js");
  vi.doUnmock("../../electron/dashboard-window.js");
  vi.doUnmock("../../src/backend/storage/windows-private-path.js");
  vi.resetModules();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function installation() {
  const resources = mkdtempSync(join(realpathSync(tmpdir()), "Relay 東京 "));
  folders.push(resources);
  const root = join(resources, "relay");
  const local = join(resources, "Local Data");
  const node = join(resources, "node", "node.exe");
  const output = join(root, "dist", "backend");
  const id = "a".repeat(64);
  const entry = join(output, id, "relay-backend.js");
  mkdirSync(join(resources, "node"));
  mkdirSync(local);
  mkdirSync(join(output, id), { recursive: true });
  writeFileSync(join(output, "current"), id);
  writeFileSync(entry, "");
  return { resources, root, node, local, entry };
}

describe.skipIf(process.platform !== "win32")("packaged Windows backend", () => {
  it("starts the installed Node with the production workspace and stops it over IPC", async () => {
    const { resources, root, node, local, entry } = installation();
    copyFileSync(process.execPath, node);
    await build({
      bundle: true, platform: "node", format: "cjs", outfile: entry,
      define: { "import.meta.url": JSON.stringify(import.meta.url) },
      stdin: { resolveDir: process.cwd(), contents: `
        import { currentApplicationDataHostFacts, installedApplicationDataWorkspace } from "./src/backend/app/config/launch-workspace.ts";
        import { readRuntimeProfile, workerBootstrapEnvironment } from "./src/models/config/secrets.ts";
        const workspace = installedApplicationDataWorkspace(currentApplicationDataHostFacts(), readRuntimeProfile());
        const worker = workerBootstrapEnvironment();
        process.once("message", message => {
          if (message.type !== "relay-dashboard-stop") throw new Error("unexpected stop");
          process.send({ type: "relay-dashboard-stopped", state: "clean" });
          process.disconnect();
        });
        process.send({ type: "hrauto-dashboard-ready", workspace, node: process.execPath, root: process.cwd(), entry: process.argv[1],
          coverage: process.env.NODE_V8_COVERAGE, options: process.env.NODE_OPTIONS,
          inheritedBuild: Object.hasOwn(process.env, "RELAY_PARENT_BUILD_ID"), workerBuild: Object.hasOwn(worker, "RELAY_PARENT_BUILD_ID"),
          display: process.env.HRAUTO_HOST_PRIMARY_DISPLAY,
          secret: process.env.SENTINEL_SECRET, disposable: process.env.RELAY_DISPOSABLE_PROFILE_WORKSPACE,
          workerLocal: worker.LOCALAPPDATA, workerSecret: worker.SENTINEL_SECRET });
      ` },
    });
    vi.stubEnv("NODE_V8_COVERAGE", join(resources, "coverage"));
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    vi.stubEnv("RELAY_PARENT_BUILD_ID", "invented-build");
    const { start } = prepareWindowsBackend(resources, {
      RELAY_PARENT_BUILD_ID: "invented-build",
      LOCALAPPDATA: local, PATH: "", SENTINEL_SECRET: "invented", RELAY_RUNTIME_PROFILE: "staging",
      RELAY_DISPOSABLE_PROFILE_WORKSPACE: join(resources, "wrong"),
    });
    await build({
      entryPoints: ["src/backend/app/host/windows-worker-job.ts"], platform: "node", format: "cjs",
      outfile: join(root, "dist", "backend", "a".repeat(64), "windows-worker-job.js"),
    });
    const { child } = start("1280x720");
    const closed = once(child, "close", { signal: AbortSignal.timeout(12_000) });
    const deadline = setTimeout(() => child.kill(), 10_000);
    const signal = AbortSignal.timeout(10_000);
    try {
      const gate = pathToFileURL(join(root, "dist", "backend", "a".repeat(64), "windows-worker-job.js"));
      expect(child.spawnargs).toEqual([node, `--import=${gate.href}`, entry]);
      const ready = ReadySchema.parse((await once(child, "message", { signal }))[0]);
      expect(ready).toEqual({
        type: "hrauto-dashboard-ready", workspace: join(local, "Relay"), node, root, entry, inheritedBuild: false, workerBuild: false,
        display: "1280x720",
      });
      const stopped = once(child, "message", { signal });
      child.send({ type: "relay-dashboard-stop" });
      expect(DashboardStoppedSchema.parse((await stopped)[0])).toEqual({ type: "relay-dashboard-stopped", state: "clean" });
      expect(await closed).toEqual([0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      clearTimeout(deadline);
      await closed;
    }
  });

  it.each<[string, RegExp]>([
    ["missing executable", /node\.exe/u],
    ["bad root", /relay folder/u],
    ["missing entry", /backend/u],
    ["absent local data", /LOCALAPPDATA/u],
    ["missing folder", /LOCALAPPDATA/u],
    ["drive root", /existing folder on a local drive/u],
    ["UNC", /existing folder on a local drive/u],
    ["invalid drive", /LOCALAPPDATA/u],
  ])("refuses %s without creating a workspace", (problem, reason) => {
    const { resources, root, node, local, entry } = installation();
    if (problem !== "missing executable") writeFileSync(node, "");
    if (problem === "bad root") {
      rmSync(root, { recursive: true });
      writeFileSync(root, "");
    }
    if (problem === "missing entry") rmSync(entry);
    const env: NodeJS.ProcessEnv = { LOCALAPPDATA: local, APPDATA: join(resources, "Roaming") };
    if (problem === "absent local data") delete env.LOCALAPPDATA;
    if (problem === "missing folder") env.LOCALAPPDATA = join(resources, "missing");
    if (problem === "drive root") env.LOCALAPPDATA = parse(local).root;
    if (problem === "UNC") env.LOCALAPPDATA = String.raw`\\server\share\Local`;
    if (problem === "invalid drive") env.LOCALAPPDATA = "1:\\Local";
    const before = readdirSync(resources, { recursive: true });
    expect(() => prepareWindowsBackend(resources, env)).toThrow(reason);
    expect(readdirSync(resources, { recursive: true })).toEqual(before);
  });

  it("refuses a mapped drive even when the directory exists", async () => {
    const { resources, local, node } = installation();
    writeFileSync(node, "");
    const drive = vi.fn(() => false);
    vi.doMock("../../src/backend/storage/windows-private-path.js", () => ({ windowsLocalDrive: drive }));
    const { prepareWindowsBackend: prepare } = await import("../../electron/backend-launch.js");
    expect(() => prepare(resources, { LOCALAPPDATA: local })).toThrow(/existing folder on a local drive/u);
    expect(drive).toHaveBeenCalledWith(parse(local).root);
    expect(readdirSync(local)).toEqual([]);
  });

  it.each(["override", "directory", "log", "window", "second launch"])("handles %s before starting Node", async problem => {
    const { resources, local, node } = installation();
    writeFileSync(node, "");
    const data = join(local, "Relay", "electron");
    if (problem === "directory") writeFileSync(join(local, "Relay"), "");
    if (problem === "log") mkdirSync(join(data, "backend.log"), { recursive: true });
    vi.stubEnv("LOCALAPPDATA", local);
    const paths = new Map<string, string>();
    const lock = vi.fn(() => {
      expect(paths.get("userData")).toBe(data);
      expect(paths.get("sessionData")).toBe(data);
      return problem !== "second launch";
    });
    const app = {
      isPackaged: true, setName: vi.fn(), commandLine: { hasSwitch: () => problem === "override" },
      setPath: (key: string, path: string) => paths.set(key, path), getPath: (key: string) => paths.get(key),
      requestSingleInstanceLock: lock, exit: vi.fn(), on: vi.fn(), whenReady: vi.fn(() => Promise.resolve()),
    };
    const showErrorBox = vi.fn();
    const BrowserWindow = vi.fn(function () { throw new Error("window unavailable"); });
    vi.doMock("electron", () => ({ app, dialog: { showErrorBox }, BrowserWindow }));
    const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
    try {
      await import("../../electron/main.js");
      await vi.waitFor(() => { expect(app.exit).toHaveBeenCalledExactlyOnceWith(problem === "second launch" ? 0 : 1); });
      expect(showErrorBox).toHaveBeenCalledTimes(problem === "second launch" ? 0 : 1);
      expect(lock).toHaveBeenCalledTimes(["override", "directory"].includes(problem) ? 0 : 1);
      expect(BrowserWindow).toHaveBeenCalledTimes(problem === "window" ? 1 : 0);
      if (problem === "second launch") expect(readdirSync(data)).toEqual([]);
      if (problem === "override") expect(readdirSync(local)).toEqual([]);
    } finally {
      if (previous) Object.defineProperty(process, "resourcesPath", previous);
      else Reflect.deleteProperty(process, "resourcesPath");
    }
  });

  it("explains a second launch during shutdown and reports an unproved job closure at the deadline", async () => {
    const { local } = installation();
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getPath: () => local, setName: vi.fn(), whenReady: () => Promise.resolve() });
    const child = Object.assign(new EventEmitter(), {
      pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(), connected: true, send: vi.fn(), kill: vi.fn(),
    });
    const log = new PassThrough();
    const kill = vi.fn(() => false);
    const showMessageBox = vi.fn();
    const group = vi.spyOn(process, "kill").mockReturnValue(true);
    const window = Object.assign(new EventEmitter(), { setMenu: vi.fn(), loadURL: vi.fn((_url: string) => Promise.resolve()), isDestroyed: () => false, show: vi.fn() });
    vi.doMock("electron", () => ({ app, Menu: { buildFromTemplate: vi.fn() }, dialog: { showMessageBox },
      screen: { getPrimaryDisplay: () => ({ size: { width: 1280, height: 720 } }) } }));
    vi.doMock("../../electron/dashboard-window.js", () => ({
      openDashboardWindow: () => window, noticePage: vi.fn(), confirmQuit: () => true,
    }));
    const start = () => ({ child, kill, reconcileExit: vi.fn() });
    vi.doMock("../../electron/backend-launch.js", () => ({ prepareWindowsHost: () => ({ start, log, iconPath: join(local, "missing.svg"), path: "backend.log" }) }));
    await import("../../electron/main.js");
    await vi.waitFor(() => { expect(child.listenerCount("exit")).toBe(1); });
    vi.useFakeTimers();
    try {
      app.emit("window-all-closed");
      await vi.advanceTimersByTimeAsync(299_999);
      expect(child.send).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      app.emit("second-instance");
      expect(showMessageBox).toHaveBeenCalledWith({ type: "info", message: "Relay is closing. Open it again once it closes." });
      await vi.advanceTimersByTimeAsync(1);
      expect(kill).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith();
      child.emit("exit", null, "SIGTERM");
      expect(group).not.toHaveBeenCalled();
      expect(z.instanceof(Buffer).parse(log.read()).toString()).toContain("BROWSER_CLOSURE_UNPROVED");
    } finally {
      vi.useRealTimers();
    }
  });
});
