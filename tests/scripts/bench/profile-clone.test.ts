import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { assertBenchRunsParked, readBenchChildExit, withBenchClone } from "../../../scripts/bench/profile-clone.js";
import { copyDisposableProfile } from "../../../scripts/verify/prelogin-rehearsal.js";
import { AuthoritySourceClosureUnprovedError } from "../../../src/backend/storage/source-closure.js";
import { testProcessImport } from "../../support/compiled-process.js";

vi.mock("../../../scripts/bench/bench-workspace.js", async original => ({
  ...await original<typeof import("../../../scripts/bench/bench-workspace.js")>(),
  benchSnapshot: () => join(realpathSync(tmpdir()), "source"),
}));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", () => ({
  applicationDataWorkspace: () => realpathSync(tmpdir()),
  disposableProfileWorkspace: undefined,
}));
vi.mock("../../../scripts/verify/prelogin-rehearsal.js", () => ({
  copyDisposableProfile: vi.fn(),
  rebindControlWorkspace: vi.fn(),
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({
  acquireRuntimeLifetimeLock: async () => ({ close: async () => undefined }),
}));
vi.mock("@napi-rs/keyring", () => ({ Entry: class {} }));

vi.mock("../../../src/backend/app/composition/startup-person-stores.js", () => ({ upgradeRegisteredPersonStores: vi.fn() }));
vi.mock("../../../src/backend/app/host/primary-display.js", () => ({ probePrimaryDisplay: () => ({ state: "unavailable", reason: "no-display" }) }));
vi.mock("../../../src/backend/storage/admission/bootstrap-admission.js", () => ({
  acquireEntrypointAdmission: (workspace: string) => ({
    readProfileRegistry: () => ({ activeProfileId: "synthetic" }),
    profiles: { admitProfile: () => ({ stateRoot: workspace, release: vi.fn() }) },
    release: vi.fn(),
  }),
}));
vi.mock("../../../src/backend/storage/sqlite/readonly-authority-snapshot.js", () => ({
  openReadOnlyDatabase: () => ({ prepare: () => ({ get: () => undefined }), close: vi.fn() }),
}));
vi.mock("../../../scripts/verify/disposable-clone-settings.js", () => ({ rebaseCloneSettings: () => [] }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function temporaryBenchRoot() {
  const scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "bench-clone-test-"));
  for (const variable of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(variable, scratch.path);
  mkdirSync(join(scratch.path, "source"));
  writeFileSync(join(scratch.path, "source.owner.json"), JSON.stringify({ pid: process.pid }));
  return scratch;
}

function exitedPid(): number {
  const exited = spawnSync(process.execPath, ["-e", ""], { timeout: 5_000 });
  expect(exited.status).toBe(0);
  return exited.pid;
}

const benchEntry = new URL("../../../scripts/bench/profile-clone.ts", import.meta.url);

function benchCli(args: string[], preload?: string) {
  const imports = preload === undefined ? [] : ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
  return spawnSync(process.execPath, ["--import", testProcessImport(), ...imports, fileURLToPath(benchEntry), ...args], {
    encoding: "utf8", timeout: 10_000,
  });
}

it.each(["returns", "throws", "copy fails"] as const)("records the owner before copying and removes the run when it %s", async outcome => {
  using scratch = temporaryBenchRoot();
  const failure = new Error("synthetic benchmark failure");
  let copiedPath: string | undefined;
  vi.mocked(copyDisposableProfile).mockImplementationOnce((_source, path) => {
    copiedPath = path;
    expect(JSON.parse(readFileSync(`${path}.owner.json`, "utf8"))).toEqual({ pid: process.pid });
    if (outcome === "copy fails") throw failure;
  });
  const result = withBenchClone("development", async () => {
    if (outcome === "throws") throw failure;
    return 42;
  });
  if (outcome === "returns") await expect(result).resolves.toBe(42);
  else await expect(result).rejects.toBe(failure);
  expect(copiedPath).toBeDefined();
  expect(existsSync(copiedPath ?? scratch.path)).toBe(false);
  expect(existsSync(`${copiedPath}.owner.json`)).toBe(false);
});

it("reclaims only dead run owners and reports missing or malformed owner records", async () => {
  using scratch = temporaryBenchRoot();
  const deadPid = exitedPid();
  const dead = join(scratch.path, "relay-bench-run-dead");
  const live = join(scratch.path, "relay-bench-run-live");
  const retained = join(scratch.path, "relay-bench-run-retained");
  const snapshot = join(scratch.path, "relay-bench-snapshot-dead");
  const missing = join(scratch.path, "relay-bench-run-missing");
  const malformed = join(scratch.path, "relay-bench-run-malformed");
  for (const path of [dead, live, retained, snapshot, missing, malformed]) mkdirSync(path);
  for (const path of [dead, snapshot]) writeFileSync(`${path}.owner.json`, JSON.stringify({ pid: deadPid }));
  writeFileSync(`${live}.owner.json`, JSON.stringify({ pid: process.pid }));
  writeFileSync(`${retained}.retained.json`, JSON.stringify({ pid: deadPid }));
  writeFileSync(`${malformed}.owner.json`, "{");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await withBenchClone("development", async () => {
    expect(existsSync(dead)).toBe(false);
    for (const path of [live, retained, snapshot, missing, malformed]) expect(existsSync(path)).toBe(true);
  });
  expect(existsSync(`${dead}.owner.json`)).toBe(false);
  for (const path of [missing, malformed]) expect(stderr).toHaveBeenCalledWith(expect.stringContaining(path));
});

it("keeps a run that its owner retains just before dying during a sweep", async () => {
  using scratch = temporaryBenchRoot();
  const deadPid = exitedPid();
  const workspace = join(scratch.path, "relay-bench-run-retained-during-sweep");
  mkdirSync(workspace);
  writeFileSync(`${workspace}.owner.json`, JSON.stringify({ pid: deadPid }));
  const kill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === deadPid) renameSync(`${workspace}.owner.json`, `${workspace}.retained.json`);
    return kill(pid, signal);
  });
  await withBenchClone("development", async () => {
    expect(existsSync(workspace)).toBe(true);
    expect(existsSync(`${workspace}.retained.json`)).toBe(true);
  });
});

it.each(["requested", "unproved source closure"] as const)("keeps a durable clone and prints the release command for %s", async reason => {
  using scratch = temporaryBenchRoot();
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic closure failure")]);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  let workspace = scratch.path;
  const result = withBenchClone("development", async (path, retain) => {
    workspace = path;
    if (reason === "unproved source closure") throw failure;
    retain();
    expect(existsSync(`${path}.retained.json`)).toBe(true);
  });
  if (reason === "unproved source closure") await expect(result).rejects.toBe(failure);
  else await result;
  expect(workspace).not.toBe(scratch.path);
  expect(existsSync(workspace)).toBe(true);
  expect(JSON.parse(readFileSync(`${workspace}.retained.json`, "utf8"))).toEqual({ pid: process.pid });
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining("node --import tsx scripts/bench/profile-clone.ts --release"));
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(workspace));
});

it("sweeps dead runs before snapshot copying and releases the resulting snapshot explicitly", () => {
  using scratch = temporaryBenchRoot();
  const orphan = join(scratch.path, "relay-bench-run-orphan");
  mkdirSync(orphan);
  writeFileSync(`${orphan}.owner.json`, JSON.stringify({ pid: exitedPid() }));
  const preload = `
    import { registerHooks } from "node:module";
    const modules = {
      "../../src/backend/app/config/runtime-isolation.js":
        'import { tmpdir } from "node:os"; export const applicationDataWorkspace = tmpdir; export const disposableProfileWorkspace = undefined;',
      "../../src/backend/storage/admission/lifetime-lock.js":
        'export const acquireRuntimeLifetimeLock = async () => ({ close: async () => {} });',
      "../verify/prelogin-rehearsal.js": \`
        import assert from "node:assert/strict";
        import { existsSync, readFileSync, readdirSync } from "node:fs";
        export function copyDisposableProfile(_source, target) {
          assert.deepEqual(readdirSync(target), []);
          assert.deepEqual(JSON.parse(readFileSync(target + ".owner.json", "utf8")), { pid: process.pid });
          assert.equal(existsSync(${JSON.stringify(orphan)}), false);
        }
        export function rebindControlWorkspace() {}
      \`,
    };
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL !== ${JSON.stringify(benchEntry.href)} || !Object.hasOwn(modules, specifier)) return nextResolve(specifier, context);
      return { url: "data:text/javascript," + encodeURIComponent(modules[specifier]), shortCircuit: true };
    } });
  `;
  const snapshot = benchCli(["development", "--snapshot"], preload);
  expect(snapshot.stderr).not.toContain("AssertionError");
  expect(snapshot.status).toBe(0);
  const workspace = snapshot.stdout.trim();
  expect(workspace).toContain(join(scratch.path, "relay-bench-snapshot-"));
  expect(existsSync(workspace)).toBe(true);
  expect(JSON.parse(readFileSync(`${workspace}.owner.json`, "utf8"))).toEqual({ pid: snapshot.pid });
  const release = benchCli(["--release", workspace]);
  expect(release.status).toBe(0);
  expect(existsSync(workspace)).toBe(false);
  expect(existsSync(`${workspace}.owner.json`)).toBe(false);
});

it("releases a retained dead run but refuses a live owner", () => {
  using scratch = temporaryBenchRoot();
  const workspace = join(scratch.path, "relay-bench-run-retained");
  mkdirSync(workspace);
  const record = `${workspace}.retained.json`;
  writeFileSync(record, JSON.stringify({ pid: process.pid }));
  const live = benchCli(["--release", workspace]);
  expect(live.status).toBe(1);
  expect(live.stderr).toContain("bench-copy-owner-live");
  expect(existsSync(workspace)).toBe(true);
  writeFileSync(record, JSON.stringify({ pid: exitedPid() }));
  const dead = benchCli(["--release", workspace]);
  expect(dead.status).toBe(0);
  expect(existsSync(workspace)).toBe(false);
  expect(existsSync(record)).toBe(false);
});

it("refuses release through nested paths, unrelated names, and symlinks", () => {
  using scratch = temporaryBenchRoot();
  const other = join(scratch.path, "unrelated");
  const nested = join(other, "relay-bench-snapshot-nested");
  const symlink = join(scratch.path, "relay-bench-snapshot-link");
  mkdirSync(nested, { recursive: true });
  symlinkSync(other, symlink, "junction");
  for (const path of [other, nested, symlink]) {
    const release = benchCli(["--release", path]);
    expect(release.status).toBe(1);
    expect(release.stderr).toContain("bench-copy-release-path-refused");
    expect(existsSync(path)).toBe(true);
  }
});

it.each([
  ["terminal", 0, null, true],
  ["parked-gate", 1, null, true],
  ["parked-write", 1, null, true],
  ["queued", 1, "paused", true],
  ["queued", 1, null, false],
  ["queued", 1, "requested", false],
  ["running", 1, null, false],
  ["parked-gate", 0, null, false],
])("admits only inert dry-run work (%s, dry run %s, pause %s)", (state, dryRun, pause, allowed) => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE runs (state TEXT, dry_run INTEGER, pause_state TEXT) STRICT");
  database.prepare("INSERT INTO runs VALUES (?, ?, ?)").run(state, dryRun, pause);
  const admit = () => assertBenchRunsParked(database);
  if (allowed) expect(admit).not.toThrow();
  else expect(admit).toThrow("bench-clone-runnable-or-live-run");
});

it.each([
  [0, null, 0, false],
  [1, null, 1, false],
  [1, null, undefined, true],
  [0, null, undefined, true],
  [1, null, 0, true],
  [null, "SIGTERM", 1, true],
] as const)("preserves custody for child exit %s, signal %s and closure receipt %s", (code, signal, receipt, retained) => {
  const retainClone = vi.fn();
  const finish = () => readBenchChildExit({ code, signal }, receipt, retainClone);
  if (code === null) expect(finish).toThrow("bench-clone-child-interrupted");
  else if (code === 0 && retained) expect(finish).toThrow("bench-clone-closure-unproved");
  else expect(finish()).toBe(code);
  expect(retainClone).toHaveBeenCalledTimes(Number(retained));
});
