import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runBench, trials } from "../../../scripts/bench/bench-result.js";
import { benchPath } from "../../../scripts/bench/bench-workspace.js";
import { readBenchChildExit, runReadBenchOnClone, withBenchClone as withBenchProfileClone } from "../../../scripts/bench/profile-clone.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";

const bench = vi.hoisted(() => ({
  workspace: undefined as string | undefined,
  fork: vi.fn(),
  spawn: vi.fn(),
  rebase: vi.fn(),
}));

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawn: bench.spawn, fork: bench.fork,
}));
vi.mock("../../../scripts/bench/bench-workspace.js", async original => ({
  ...await original<typeof import("../../../scripts/bench/bench-workspace.js")>(),
  benchSnapshot: () => join(realpathSync(tmpdir()), "source"),
}));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", () => ({
  get disposableProfileWorkspace() { return bench.workspace; },
  applicationDataWorkspace: () => bench.workspace ?? realpathSync(tmpdir()),
}));
vi.mock("../../../scripts/verify/prelogin-rehearsal.js", () => ({
  copyDisposableProfile: vi.fn(), rebindControlWorkspace: vi.fn(),
}));
vi.mock("@napi-rs/keyring", () => ({ Entry: class {} }));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({
  acquireRuntimeLifetimeLock: async () => ({ close: vi.fn() }),
}));
vi.mock("../../../src/backend/app/composition/startup-person-stores.js", () => ({ upgradeRegisteredPersonStores: vi.fn() }));
vi.mock("../../../src/backend/app/host/primary-display.js", () => ({ probePrimaryDisplay: () => undefined }));
vi.mock("../../../src/models/config/host-display.js", () => ({
  hostConfigFacts: () => ({}), establishHostPrimaryDisplay: vi.fn(), hostPrimaryDisplayEnvironment: () => ({}),
}));
vi.mock("../../../src/backend/storage/admission/bootstrap-admission.js", () => ({
  acquireEntrypointAdmission: () => ({
    readProfileRegistry: () => ({ activeProfileId: "synthetic" }),
    profiles: { admitProfile: () => ({ stateRoot: bench.workspace ?? tmpdir(), release: vi.fn() }) },
    release: vi.fn(),
  }),
}));
vi.mock("../../../src/backend/storage/sqlite/readonly-authority-snapshot.js", () => ({
  openReadOnlyDatabase: () => ({ prepare: () => ({ get: () => undefined }), close: vi.fn() }),
}));
vi.mock("../../../scripts/verify/disposable-clone-settings.js", () => ({ rebaseCloneSettings: bench.rebase }));

afterEach(() => {
  bench.workspace = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function syntheticRoot() {
  const root = mkdtempDisposableSync(join(realpathSync(tmpdir()), "read-bench-test-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root.path);
  mkdirSync(join(root.path, "source"));
  writeFileSync(join(root.path, "source.owner.json"), JSON.stringify({ pid: process.pid }));
  vi.stubEnv("BENCH_PARENT_ONLY", "synthetic");
  vi.stubEnv(RUNTIME_PROFILE_ENV, "staging");
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return root;
}

function requireReleased(root: string) {
  if (readdirSync(root).sort().join(",") !== "source,source.owner.json") throw new Error("private copy retained after verified shutdown");
}

it("rejects #2517 c711cbfdb2 retention after a failed timing gate with verified shutdown", async () => {
  using root = syntheticRoot();
  await withBenchProfileClone("development", async (workspace, retain) => {
    const code = readBenchChildExit({ code: 1, signal: null }, 1, retain);
    expect(existsSync(`${workspace}.retained.json`)).toBe(false);
    if (code !== 0) retain();
    expect(existsSync(workspace)).toBe(true);
    expect(existsSync(`${workspace}.retained.json`)).toBe(true);
  });
  expect(() => requireReleased(root.path)).toThrow("private copy retained after verified shutdown");
});

const existingOutcomes = ["pass", "failed gate", "missing sample", "rebase failure", "spawn failure"] as const;

async function checkReadClone(outcome: typeof existingOutcomes[number] | "child error") {
  using root = syntheticRoot();
  const failure = new Error(outcome);
  const child = Object.assign(new EventEmitter(), { pid: outcome === "spawn failure" ? undefined : 123 });
  const run = vi.fn(async (workspace: string) => {
    expect(bench.rebase).toHaveBeenCalledWith(expect.objectContaining({ workspace, owner: "bench-clone" }));
    if (outcome === "missing sample") runBench("first read", { ms: trials(2) }, { ms: [1] });
    return outcome !== "failed gate";
  });
  const send = vi.fn((message: unknown, done: (error: null) => void) => {
    child.emit("message", message);
    done(null);
  });
  vi.stubGlobal("process", Object.create(process, {
    send: { value: send }, exitCode: { value: undefined, writable: true },
  }));
  if (outcome === "rebase failure") bench.rebase.mockImplementationOnce(() => { throw failure; });
  bench.spawn.mockImplementationOnce((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    bench.workspace = options.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
    expect(options.env[RUNTIME_PROFILE_ENV]).toBe("development");
    expect(options.env.BENCH_PARENT_ONLY).toBeUndefined();
    expect(bench.workspace).toMatch(/relay-bench-run-/u);
    if (outcome === "child error" || outcome === "spawn failure") {
      queueMicrotask(() => child.emit("error", failure));
    } else {
      void runReadBenchOnClone("development", "synthetic", run).then(
        () => child.emit("close", process.exitCode, null),
        error => child.emit("close", error === failure ? 1 : 2, null),
      );
    }
    return child;
  });
  const result = runReadBenchOnClone("development", "synthetic", run);
  if (outcome === "child error" || outcome === "spawn failure") await expect(result).rejects.toBe(failure);
  else {
    await result;
    const code = outcome === "pass" ? 0 : 1;
    expect(process.exitCode).toBe(code);
    if (outcome !== "rebase failure") expect(send).toHaveBeenCalledWith({ kind: "read-bench-closed", code }, expect.any(Function));
  }
  expect(bench.spawn).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(Number(outcome === "pass" || outcome === "failed gate" || outcome === "missing sample"));
  if (outcome === "rebase failure" || outcome === "child error") {
    expect(send).not.toHaveBeenCalled();
    expect(existsSync(`${bench.workspace}.retained.json`)).toBe(true);
    expect(existsSync(String(bench.workspace))).toBe(true);
  } else requireReleased(root.path);
}

it.each(existingOutcomes)("checks read clone custody through launcher and child for %s", async outcome => {
  await checkReadClone(outcome);
});

it("retains the private copy when a started child errors without confirming shutdown", async () => {
  await checkReadClone("child error");
});

it("prepares the private workspace before launch and delivers the port reported by that child", async () => {
  using root = syntheticRoot();
  const child = new EventEmitter();
  await withBenchProfileClone("development", async workspace => {
    bench.fork.mockImplementationOnce((_entry: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(options.env).not.toHaveProperty("BENCH_PARENT_ONLY");
      expect(options.env).toMatchObject({ [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace, [RUNTIME_PROFILE_ENV]: "development" });
      return child;
    });
    expect(bench.rebase).toHaveBeenCalledWith(expect.objectContaining({ workspace }));
    const { launchBenchBackend } = await import("../../../scripts/bench/profile-launch.js");
    const input = { entry: "synthetic", workspace, profile: "development", args: [workspace], env: { BENCH_PARENT_ONLY: "override" } };
    const { ready } = launchBenchBackend(input);
    expect(bench.fork).toHaveBeenCalledExactlyOnceWith("synthetic", [workspace], expect.any(Object));
    const use = vi.fn();
    const started = ready.then(use);
    child.emit("message", { type: "unrelated", port: 3940 });
    child.emit("message", { type: "hrauto-dashboard-ready", port: 52813 });
    await started;
    expect(use).toHaveBeenCalledExactlyOnceWith({ workspace, port: 52813 });
  });
  requireReleased(root.path);
});

it("refuses the clone callback and releases the copy on failed settings preparation", async () => {
  using root = syntheticRoot();
  const use = vi.fn();
  bench.rebase.mockImplementationOnce(() => { throw new Error("synthetic settings refusal"); });
  await expect(withBenchProfileClone("development", use)).rejects.toThrow("synthetic settings refusal");
  expect(use).not.toHaveBeenCalled();
  expect(bench.fork).not.toHaveBeenCalled();
  requireReleased(root.path);
});

it("returns the ephemeral port assigned to the benchmark listener", async () => {
  const { createServer } = await import("node:net");
  const { listenBench } = await import("../../../scripts/bench/profile-launch.js");
  await using server = createServer();
  const port = await listenBench(server);
  expect(port).toBeGreaterThan(0);
  expect(server.address()).toMatchObject({ address: "127.0.0.1", port });
});

it("clears parent profile and port inputs and releases a failed gate", async () => {
  using root = syntheticRoot();
  vi.stubEnv(DISPOSABLE_PROFILE_WORKSPACE_ENV, join(root.path, "untrusted"));
  vi.stubEnv("PORT", "3940");
  const { benchServeEnvironment } = await import("../../../scripts/bench/profile-launch.js");
  const passed = await withBenchProfileClone("development", async workspace => {
    const env = benchServeEnvironment(workspace, false);
    expect(env[DISPOSABLE_PROFILE_WORKSPACE_ENV]).toBe(workspace);
    expect(env.PORT).toBeUndefined();
    expect(benchPath(workspace)).toBe(workspace);
    expect(() => benchPath(root.path)).toThrow("bench-path-outside-clone");
    expect(process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV]).toBeUndefined();
    return false;
  });
  expect(passed).toBe(false);
  expect(() => benchPath(root.path)).toThrow("bench-clone-required");
  requireReleased(root.path);
});
