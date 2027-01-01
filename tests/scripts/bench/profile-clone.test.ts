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
import { credentialKeychainTestEnvironment } from "../../support/helpers/credential-keychain-fake.js";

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

it.each(["current", "upgrade"])("retains shutdown debt and source bytes through genuine clone rebinding (%s)", schema => {
  const script = `
    import assert from "node:assert/strict";
    import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { DatabaseSync } from "node:sqlite";
    import { createBoundProfileFixture, prepareUnenrolledPredecessor } from "./tests/support/helpers/admission-fixture.js";
    import { restoreSchema18WorkbookReferenceFixture, removeEmptySchema18WorkbookCatalog,
      removeEmptySchema17OcrReview, removeSchema15RunPause,
      removeEmptyExclusiveSessionLeaseFixture } from "./tests/support/fixtures/storage/historical-run-schema.js";
    import { removeSchema16PersonPreferences } from "./tests/support/fixtures/storage/person-preferences-predecessor.js";
    import { restoreEmptyPreMasterWorkbookFixture } from "./tests/support/helpers/workbooks/pre-master-schema.js";
    import { restorePreReadingArtifactRetention } from "./tests/support/fixtures/storage/pre-reading-artifact-retention.js";
    import { copyDisposableProfile, rebindControlWorkspace } from "./scripts/verify/prelogin-rehearsal.js";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.js";
    import { acquireEntrypointAdmission } from "./src/backend/storage/admission/bootstrap-admission.js";
    import { createProfileRegistry } from "./src/backend/profiles/registry.js";
    import { upgradeRegisteredPersonStores } from "./src/backend/app/composition/startup-person-stores.js";
    import { fixedLayoutEntries } from "./src/backend/storage/maintenance/fixed-layout.js";
    import { openShutdownMarkers, shutdownBackupPendingBeforeLock } from "./src/backend/storage/maintenance/shutdown-markers.js";
    import { writePendingShutdownBackup, readPendingShutdownBackup } from "./src/backend/storage/maintenance/shutdown-backup-launch.js";
    import { inspectOpenDatabase } from "./src/backend/storage/sqlite/backup-inspection.js";
    import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./src/backend/storage/sqlite/migrations.js";
    const upgrade = ${JSON.stringify(schema)} === "upgrade";
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    const source = await createBoundProfileFixture({ lifetime });
    const target = realpathSync(mkdtempSync(join(tmpdir(), "bench-marker-rebind-")));
    let machine;
    let cloneLifetime;
    try {
      const profileId = source.admission.profileBinding.profileId;
      if (upgrade) {
        createProfileRegistry(source.machine).advanceSession(null);
        prepareUnenrolledPredecessor(source.machine, profileId);
      }
      const registry = source.machine.readProfileRegistry();
      assert.equal(registry.activeProfileId, upgrade ? null : profileId);
      await source.closeController();
      if (upgrade) {
        const database = new DatabaseSync(source.path);
        try {
          database.exec("BEGIN EXCLUSIVE");
          restoreSchema18WorkbookReferenceFixture(database);
          removeEmptySchema18WorkbookCatalog(database);
          removeEmptySchema17OcrReview(database);
          removeSchema16PersonPreferences(database);
          removeSchema15RunPause(database);
          removeEmptyExclusiveSessionLeaseFixture(database);
          restoreEmptyPreMasterWorkbookFixture(database);
          restorePreReadingArtifactRetention(database);
          database.exec("UPDATE database_states SET schema_version=11 WHERE id=1; PRAGMA user_version=11; COMMIT");
          assert.equal(inspectOpenDatabase(database, 11).schemaVersion, 11);
        } finally { database.close(); }
      }
      writePendingShutdownBackup(source.workspace, [profileId], upgrade ? true : undefined);
      assert.equal(openShutdownMarkers(source.workspace).noteStop(), true);
      const before = fixedLayoutEntries(join(source.workspace, ".tracker"));
      const sourceDebt = join(source.workspace, ".tracker", "control", "shutdown-backup.pending.json");
      const debt = readFileSync(sourceDebt);
      copyDisposableProfile(source.workspace, target, "tracker");
      rebindControlWorkspace(target, target);
      const control = join(target, ".tracker", "control");
      assert.deepEqual(readFileSync(join(control, "shutdown-backup.pending.json")), debt);
      assert.equal(readFileSync(join(control, "stop-incomplete")).length, 0);
      assert.deepEqual([...readPendingShutdownBackup(target)], [profileId]);
      assert.equal(shutdownBackupPendingBeforeLock(target), !upgrade);
      cloneLifetime = await RuntimeLifetimeLock.acquire(0);
      await upgradeRegisteredPersonStores(target, cloneLifetime, { primaryDisplay: null });
      machine = acquireEntrypointAdmission(target, "exclusive", cloneLifetime);
      assert.deepEqual(machine.readProfileRegistry(), registry);
      assert.equal(machine.stateRoot, join(target, ".tracker", "data"));
      assert.equal(machine.artifactRoot, join(target, ".tracker", "data", "artifacts"));
      cloneLifetime.assertWorkspace(target);
      const person = machine.profiles.admitProfile(profileId);
      try {
        if (upgrade) assert.throws(() => person.assertProfileRuntime(), /profile-session-not-current/u);
        else person.assertProfileRuntime();
        assert.equal(person.stateRoot, join(target, ".tracker", "data", "profiles", profileId));
        const database = new DatabaseSync(join(person.stateRoot, "state.db"), { readOnly: true });
        try {
          const current = inspectOpenDatabase(database, CURRENT_AUTHORITY_SCHEMA_VERSION);
          assert.equal(current.profileId, profileId);
          assert.equal(current.installationId, registry.installationId);
          assert.equal(current.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
        } finally { database.close(); }
      } finally { person.release(); }
      assert.deepEqual(readFileSync(join(control, "shutdown-backup.pending.json")), debt);
      assert.equal(readFileSync(join(control, "stop-incomplete")).length, 0);
      assert.equal(existsSync(join(target, ".tracker", "data", "shutdown-backup.pending.json")), false);
      assert.deepEqual(fixedLayoutEntries(join(source.workspace, ".tracker")), before);
      assert.deepEqual(readFileSync(sourceDebt), debt);
    } finally {
      machine?.release();
      await cloneLifetime?.close();
      await source.close();
      await lifetime.close();
      rmSync(target, { recursive: true, force: true });
    }
  `;
  const result = spawnSync(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 10_000, env: credentialKeychainTestEnvironment(process.env),
  });
  expect(result.stderr).not.toContain("AssertionError");
  expect(result.status, result.stderr).toBe(0);
});
