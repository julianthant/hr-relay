import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach,describe,it,vi } from "vitest";
import { BRANCH_BINDING_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { initGitCheckout } from "../../support/helpers/checkout-git.js";

const viteRoot = fileURLToPath(new URL("../../../node_modules/vite", import.meta.url));
const FRONTEND_LAUNCH = "../../../scripts/dev/frontend-launch.js";
const mocks = vi.hoisted(() => ({ spawn: vi.fn<(command: string, args: readonly string[], options: SpawnOptions) => Child>() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: mocks.spawn,
}));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync(path: Parameters<typeof actual.readFileSync>[0], options: Parameters<typeof actual.readFileSync>[1] = {}) {
      if (path === join(viteRoot, "package.json")) {
        return JSON.stringify({ name: "vite", bin: { vite: "relocated/cli.js" } });
      }
      return actual.readFileSync(path, options);
    },
  };
});

class Child extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((_signal: NodeJS.Signals) => true);
  close(code = 0): void { this.exitCode = code; this.emit("exit", code, null); this.emit("close", code, null); }
}

async function launch(checkout?: string, args: readonly string[] = [], frontendOwnerFile?: string) {
  vi.resetModules();
  const children: Child[] = [];
  mocks.spawn.mockReset().mockImplementation(() => {
    const child = new Child();
    children.push(child);
    return child;
  });
  const signals = new EventEmitter();
  const output: string[] = [];
  const module = await import("../../../scripts/dev/dashboard.js");
  const options = checkout === undefined ? {} : module.launchOptionsFromArguments(args, checkout);
  assert.ok(!("scenario" in options));
  const done = module.runDevDashboard({ ...options, signals, frontendOwnerFile, writeError: message => output.push(message) });
  return { children, signals, output, done };
}

async function launchWindow() {
  const checkout = initGitCheckout("development");
  vi.doMock(FRONTEND_LAUNCH, async original => ({
    ...await original<typeof import("../../../scripts/dev/frontend-launch.js")>(),
    windowLaunch: (_root: string, { profile }: { profile: string }) => ({ command: "electron-program", args: [`window-of-${profile}`] }),
  }));
  try { return await launch(checkout, ["--window"]); }
  finally {
    vi.doUnmock(FRONTEND_LAUNCH);
    rmSync(checkout, { recursive: true, force: true });
  }
}

afterEach(() => { vi.useRealTimers(); });

describe("dashboard launcher", () => {
  it.each(["flat", "converted"])("records a forced stop only in a converted disposable workspace (%s)", async layout => {
    const { LAUNCHER_STOP_MS } = await import("../../../src/backend/app/bootstrap/stop-limit.js");
    vi.resetModules();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-disposable-")));
    const data = join(root, ".tracker", "data");
    mkdirSync(join(root, ".tracker"), { mode: 0o700 });
    mkdirSync(data, { mode: 0o700 });
    mkdirSync(join(root, ".tracker", "control"), { mode: 0o700 });
    writeFileSync(join(root, ".tracker", "control", "installation.json"), "{}");
    if (layout === "flat") writeFileSync(join(data, "state.db"), "");
    vi.doMock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
      ...await original<object>(), applicationDataWorkspace: () => layout === "flat" ? root : join(root, "installed"),
    }));
    try {
      const dashboard = await import("../../../scripts/dev/dashboard.js");
      await import("../../../src/backend/app/config/runtime-isolation.js");
      vi.stubEnv(DISPOSABLE_PROFILE_WORKSPACE_ENV, root);
      const signals = new EventEmitter();
      const child = new Child();
      mocks.spawn.mockReturnValueOnce(child);
      vi.useFakeTimers();
      const done = dashboard.runDevDashboard({ signals, mode: "backend", profile: "development" });
      signals.emit("SIGTERM");
      vi.advanceTimersByTime(LAUNCHER_STOP_MS);
      assert.equal(await done, 1);
      assert.deepEqual(child.kill.mock.calls, [["SIGTERM"], ["SIGKILL"]]);
      assert.deepEqual(readdirSync(data), layout === "flat" ? ["state.db"] : []);
      assert.deepEqual(readdirSync(join(root, ".tracker", "control")),
        layout === "flat" ? ["installation.json"] : ["installation.json", "stop-incomplete"]);
    } finally {
      vi.unstubAllEnvs();
      vi.doUnmock("../../../src/backend/app/config/runtime-isolation.js");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends both live children if the stop notice cannot load", async () => {
    vi.useFakeTimers();
    const { LAUNCHER_STOP_MS } = await import("../../../src/backend/app/bootstrap/stop-limit.js");
    vi.doMock("../../../src/backend/storage/maintenance/fixed-layout.js", () => { throw new Error("unavailable"); });
    try {
      const { children, signals, done, output } = await launch();
      children[0].emit("message", { type: "hrauto-dashboard-ready" });
      signals.emit("SIGTERM");
      vi.advanceTimersByTime(LAUNCHER_STOP_MS);
      assert.equal(await done, 1);
      assert.deepEqual(children.map(child => child.kill.mock.calls), [[["SIGTERM"], ["SIGKILL"]], [["SIGTERM"], ["SIGKILL"]]]);
      assert.ok(output.includes("Relay could not save the stop notice.\n"));
    } finally {
      vi.doUnmock("../../../src/backend/storage/maintenance/fixed-layout.js");
      vi.resetModules();
    }
  });

  it("bounds a hung stop once, ends only live children and records the forced backend stop", async () => {
    vi.useFakeTimers();
    const { SHUTDOWN_BACKUP_WAIT_MS } = await import("../../../src/backend/app/bootstrap/secure-env-bootstrap.js");
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-stop-")));
    const workspace = join(directory, "workspace");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(join(workspace, ".tracker"), { mode: 0o700 });
    mkdirSync(join(workspace, ".tracker", "control"), { mode: 0o700 });
    mkdirSync(join(workspace, ".tracker", "data"), { mode: 0o700 });
    writeFileSync(join(workspace, ".tracker", "control", "installation.json"), "{}");
    vi.doMock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
      ...await original<object>(), applicationDataWorkspace: () => workspace,
    }));
    const owner = join(directory, "owner");
    try {
      const { children, signals, done } = await launch(undefined, [], owner);
      children[0].emit("message", { type: "hrauto-dashboard-ready" });
      signals.emit("SIGTERM");
      children[1].close();
      const drain = WORKER_GRACEFUL_STOP_TIMEOUT_MS + WORKER_SIGTERM_TIMEOUT_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS + WORKER_EXIT_SETTLEMENT_TIMEOUT_MS;
      await vi.advanceTimersByTimeAsync(drain + SHUTDOWN_BACKUP_WAIT_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS - 1);
      signals.emit("SIGINT");
      assert.deepEqual(children[0].kill.mock.calls, [["SIGTERM"]]);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      assert.deepEqual(children[0].kill.mock.calls, [["SIGTERM"], ["SIGKILL"]]);
      assert.deepEqual(children[1].kill.mock.calls, [["SIGTERM"]]);
      assert.equal(await done, 1);
      assert.equal(signals.listenerCount("SIGTERM"), 0);
      children[0].close();
      assert.deepEqual(readdirSync(directory), ["workspace"]);
      assert.deepEqual(readdirSync(join(workspace, ".tracker", "data")), []);
      assert.deepEqual(readdirSync(join(workspace, ".tracker", "control")), ["installation.json", "stop-incomplete"]);
      const next = await launch(undefined, [], owner);
      next.signals.emit("SIGTERM");
      next.children[0].close(124);
      assert.equal(await next.done, 124);
      assert.equal(vi.getTimerCount(), 0);
      assert.deepEqual(readdirSync(directory), ["workspace"]);
    } finally {
      vi.doUnmock("../../../src/backend/app/config/runtime-isolation.js");
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("starts the frontend only after its owned backend sends readiness, without npm wrappers", async () => {
    const { children, signals, done } = await launch();
    assert.equal(children.length, 1, "Vite must wait for BFF readiness");
    assert.equal(mocks.spawn.mock.calls[0][0], process.execPath);
    assert.ok(mocks.spawn.mock.calls[0][1].includes("cli"));
    children[0].emit("message", { type: "unrelated" });
    assert.equal(children.length, 1);
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    assert.equal(children.length, 2);
    assert.equal(mocks.spawn.mock.calls[1][0], process.execPath);
    assert.equal(mocks.spawn.mock.calls[1][1][0], join(viteRoot, "relocated", "cli.js"));
    assert.deepEqual(mocks.spawn.mock.calls[1][1].slice(1), ["--config", "vite.dashboard.config.ts"]);
    assert.equal(mocks.spawn.mock.calls[0][2].env, mocks.spawn.mock.calls[1][2].env);
    signals.emit("SIGINT"); children.forEach(child => child.close());
    assert.equal(await done, 0);
  });

  it.each(["staging", "development"])("starts both children with the %s checkout profile", async branch => {
    const checkout = initGitCheckout(branch);
    try {
      const { children, signals, done } = await launch(checkout);
      children[0].emit("message", { type: "hrauto-dashboard-ready" });
      assert.deepEqual(mocks.spawn.mock.calls.map(call => call[2].env?.[RUNTIME_PROFILE_ENV]), [branch, branch]);
      signals.emit("SIGINT");
      children.forEach(child => child.close());
      assert.equal(await done, 0);
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });

  it("opens the window beside the services and stops both services when it closes", async () => {
    const { children, done } = await launchWindow();
    assert.equal(children.length, 1, "the window waits for the backend");
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    assert.deepEqual(mocks.spawn.mock.calls[2].slice(0, 2), ["electron-program", ["window-of-development"]]);
    assert.deepEqual(mocks.spawn.mock.calls[2][2].stdio, ["inherit", "inherit", "inherit", "ipc"], "the window sees its launcher end");
    children[2].close();
    assert.deepEqual(children.map(child => child.kill.mock.calls), [[["SIGTERM"]], [["SIGTERM"]], []]);
    children[0].close();
    children[1].close();
    assert.equal(await done, 0);
  });

  it("stops the window with the services on Ctrl+C", async () => {
    const { children, signals, done } = await launchWindow();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    signals.emit("SIGINT");
    assert.deepEqual(children.map(child => child.kill.mock.calls), [[["SIGINT"]], [["SIGINT"]], [["SIGINT"]]]);
    children.forEach(child => child.close());
    assert.equal(await done, 0);
  });

  it.each(["--backend-only", "--web-only"])("rejects a window with %s", async mode => {
    const { launchOptionsFromArguments } = await import("../../../scripts/dev/dashboard.js");
    assert.throws(() => launchOptionsFromArguments(["--window", mode]), /requires the combined dashboard/u);
  });

  it("rejects a window of another ref", async () => {
    const { launchOptionsFromArguments } = await import("../../../scripts/dev/dashboard.js");
    assert.throws(() => launchOptionsFromArguments(["--window", "--seeded", "--ref", "HEAD"]), /opens this checkout only/u);
  });

  it("passes the same registered branch to both children", async () => {
    const checkout = initGitCheckout("task/demo");
    const binding = { branch: "task/demo", folder: "branch-task-demo", profile: "development",
      backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 };
    const row = { id: "10000000-0000-4000-8000-000000000001", binding };
    const registry = "../../../src/backend/app/config/branch-registry.js";
    vi.doMock(registry, async original => ({
      ...await original<typeof import("../../../src/backend/app/config/branch-registry.js")>(),
      findBranch: () => ({ ...row, workspace: checkout }),
    }));
    try {
      const { children, signals, done } = await launch(checkout);
      children[0].emit("message", { type: "hrauto-dashboard-ready" });
      assert.equal(children.length, 2);
      for (const call of mocks.spawn.mock.calls) {
        assert.equal(call[2].env?.[RUNTIME_PROFILE_ENV], "branch:task/demo");
        assert.equal(call[2].env?.[BRANCH_BINDING_ENV], JSON.stringify(row));
      }
      signals.emit("SIGINT");
      children.forEach(child => child.close());
      assert.equal(await done, 0);
    } finally {
      vi.doUnmock(registry);
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("refuses frontend launch when backend startup fails", async () => {
    const { children, done, output } = await launch();
    children[0].close(7);
    assert.equal(await done, 7);
    assert.equal(children.length, 1);
    assert.match(output.join(""), /bff stopped/u);
  });

  it("starts the web when readiness arrives after 31s and prints the progress line once", async () => {
    vi.useFakeTimers();
    const { children, signals, done, output } = await launch();
    await vi.advanceTimersByTimeAsync(31_000);
    assert.equal(children.length, 1);
    assert.deepEqual(output.filter(line => line.includes("still starting")), ["[dashboard] still starting (preparing saved data)...\n"]);
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    assert.equal(children.length, 2);
    assert.deepEqual(children[0].kill.mock.calls, []);
    signals.emit("SIGINT"); children.forEach(child => child.close());
    assert.equal(await done, 0);
  });

  it.each([0, 1])("stops and awaits the sibling when child %i exits", async index => {
    const { children, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    children[index].close(4);
    assert.deepEqual(children[1 - index].kill.mock.calls, [["SIGTERM"]]);
    children[1 - index].close(); assert.equal(await done, 4);
  });

  it.each([
    { childIndex: 1, signal: "SIGTERM", delivered: true, code: 143, expected: 0 },
    { childIndex: 1, signal: "SIGTERM", delivered: false, code: 143, expected: 143 },
    { childIndex: 1, signal: "SIGTERM", delivered: true, code: 7, expected: 7 },
    { childIndex: 1, signal: "SIGINT", delivered: true, code: 143, expected: 143 },
    { childIndex: 0, signal: "SIGTERM", delivered: true, code: 143, expected: 143 },
  ])("returns $expected when child $childIndex exits $code after $signal delivery=$delivered", async ({ childIndex, signal, delivered, code, expected }) => {
    const { children, signals, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    children[childIndex].kill.mockReturnValue(delivered);
    signals.emit(signal);
    assert.deepEqual(children[childIndex].kill.mock.calls, [[signal]]);
    children[childIndex].close(code);
    children[1 - childIndex].close();
    assert.equal(await done, expected);
  });

  it("reports Vite exit 143 before the launcher stops it", async () => {
    const { children, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    children[1].close(143);
    assert.deepEqual(children[1].kill.mock.calls, []);
    children[0].close();
    assert.equal(await done, 143);
  });

  it("keeps signal ownership through repeated Ctrl+C and reaps both children", async () => {
    const { children, signals, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    signals.emit("SIGINT"); signals.emit("SIGINT");
    assert.ok(children.every(child => child.kill.mock.calls.length === 1));
    let settled = false; void done.then(() => { settled = true; });
    children[0].close(); await Promise.resolve(); assert.equal(settled, false);
    assert.equal(signals.listenerCount("SIGINT"), 1);
    children[1].close(); assert.equal(await done, 0);
    assert.equal(signals.listenerCount("SIGINT"), 0);
  });

  it.skipIf(process.platform === "win32")("forwards a closed terminal's SIGHUP once and waits for both children", async () => {
    const { children, signals, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    signals.emit("SIGHUP");
    signals.emit("SIGHUP");
    assert.deepEqual(children.map(child => child.kill.mock.calls), [[["SIGHUP"]], [["SIGHUP"]]]);
    children.forEach(child => child.close());
    assert.equal(await done, 0);
    assert.equal(signals.listenerCount("SIGHUP"), 0);
  });

  it.each(["SIGINT", "SIGSEGV"] as const)("accounts for child termination by %s during shutdown", async signal => {
    const { children, signals, done } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    signals.emit("SIGINT");
    children[0].signalCode = signal;
    children[0].emit("exit", null, signal); children[0].emit("close", null, signal);
    children[1].close();
    assert.equal(await done, signal === "SIGINT" ? 0 : 1);
  });

  it.each([
    { title: "no profile", args: ["--store-directory", "/preview-store"] },
    { title: "no profile and every preview switch", args: ["--store-directory", "/preview-store", "--backend-port", "4101", "--lock-port", "4102", "--frontend-port", "4103"] },
  ])("refuses preview-only switches with $title before starting a child", async ({ args }) => {
    vi.resetModules();
    mocks.spawn.mockReset();
    const module = await import("../../../scripts/dev/dashboard.js");
    assert.throws(() => module.launchOptionsFromArguments(args),
      { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
    assert.equal(mocks.spawn.mock.calls.length, 0);
  });

  it.each(["production", "staging", "development"])("rejects --profile %s", async profile => {
    vi.resetModules();
    mocks.spawn.mockReset();
    const module = await import("../../../scripts/dev/dashboard.js");
    const args = profile === "development" ? ["--profile=development"] : ["--profile", profile];
    assert.throws(() => module.launchOptionsFromArguments(args), /The checkout branch selects the profile/u);
    assert.equal(mocks.spawn.mock.calls.length, 0);
  });

  it("rejects the retired preview profile before spawning", async () => {
    vi.resetModules();
    mocks.spawn.mockReset();
    const { launchOptionsFromArguments } = await import("../../../scripts/dev/dashboard.js");
    assert.throws(() => launchOptionsFromArguments(["--profile", "preview"]), /The checkout branch selects the profile/u);
    assert.equal(mocks.spawn.mock.calls.length, 0);
  });

  it.each(["--backend-only", "--web-only"])("rejects seeded with %s", async mode => {
    const { launchOptionsFromArguments } = await import("../../../scripts/dev/dashboard.js");
    assert.throws(() => launchOptionsFromArguments(["--seeded", mode]), { name: "SeededLaunchRefusedError" });
  });

  it("reports a spawn failure and waits for the owned backend", async () => {
    const { children, done, output } = await launch();
    children[0].emit("message", { type: "hrauto-dashboard-ready" });
    children[1].emit("error", new Error("spawn refused")); children[1].close();
    assert.deepEqual(children[0].kill.mock.calls, [["SIGTERM"]]);
    children[0].close(); assert.equal(await done, 1);
    assert.match(output.join(""), /could not start web: spawn refused/u);
  });
});
