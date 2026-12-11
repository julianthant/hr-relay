import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { assertBenchRunsParked, readBenchChildExit, withBenchProfileClone } from "../../../scripts/bench/profile-clone.js";
import { copyDisposableProfile } from "../../../scripts/verify/prelogin-rehearsal.js";
import { AuthoritySourceClosureUnprovedError } from "../../../src/backend/storage/source-closure.js";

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

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function temporaryBenchRoot() {
  const scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "bench-clone-test-"));
  for (const variable of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(variable, scratch.path);
  return scratch;
}

function exitedPid(): number {
  const exited = spawnSync(process.execPath, ["-e", ""], { timeout: 5_000 });
  expect(exited.status).toBe(0);
  return exited.pid;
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
  const result = withBenchProfileClone("development", async () => {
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
  await withBenchProfileClone("development", async () => {
    expect(existsSync(dead)).toBe(false);
    for (const path of [live, retained, snapshot, missing, malformed]) expect(existsSync(path)).toBe(true);
  });
  expect(existsSync(`${dead}.owner.json`)).toBe(false);
  for (const path of [missing, malformed]) expect(stderr).toHaveBeenCalledWith(expect.stringContaining(path));
});

it.each(["requested", "unproved source closure"] as const)("keeps a durable clone and prints the release command for %s", async reason => {
  using scratch = temporaryBenchRoot();
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic closure failure")]);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  let workspace = scratch.path;
  const result = withBenchProfileClone("development", async (path, retain) => {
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
