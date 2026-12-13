import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, it, expect, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/backend/storage/sqlite/migrations.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { importProfileLibrary, resolveSourceRef, runProfileCopy, type Git } from "../../../scripts/profiles/profile-copy.js";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";
import { createBackupFixtures } from "../../support/helpers/storage/backup-fixtures.js";
import { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { runRecordOf } from "../../support/helpers/backend/dashboard-harness.js";
import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { credentialKeychainTestEnvironment, FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, systemClock);
function workspace() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "relay-profile-copy-")));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it("imports the newest production workbook library into the independently signed-up copy while the source stays open", async () => {
  const source = await openCurrentWorld();
  const destinationWorkspace = workspace();
  const destination = await createBoundProfileFixture({ workspace: destinationWorkspace });
  cleanups.push(() => destination.close());
  const library = createWorkbookLibraryService({ repository: source.database.authority.workbooks, clock: systemClock, sync: unexpectedWorkbookSync });
  library.create({ name: "Example roster", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "Sheet", width: 1, hidden: [],
    rows: [{ id: "row", cells: [{ value: "Example" }] }] }] });
  await takeBackup(source);
  const queued = runRecordOf({ seed: 596, enqueuedAt: systemClock.now().toISOString() });
  if (source.database.authority.runtimeConfig.get() === undefined) source.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  source.database.authority.runs.enqueue(queued);
  library.create({ name: "Latest workbook", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "Sheet", width: 1, hidden: [], rows: [{ id: "row", cells: [{ value: "Latest" }] }] }] });
  const backup = await takeBackup(source);
  const binding = destination.admission.profileBinding, sourceProfile = source.admission.profileBinding.profileId;
  const generation = source.database.getMeta().authorityGeneration;
  await destination.closeController();

  const lock = await acquireRuntimeLifetimeLock(0);
  cleanups.push(() => lock.close());
  const options = { sourceWorkspace: source.workspace, targetWorkspace: destinationWorkspace, sourceProfile };
  const imported = await importProfileLibrary(options, lock);
  expect(imported.sourceBackup.backupFileName).toBe(backup.manifest.backupFileName);
  expect(imported.created).toBe(2);
  expect(imported.history.runs).toBe(1);
  expect((await importProfileLibrary(options, lock)).unchanged).toBe(2);

  using mirror = new DatabaseSync(join(destination.stateRoot, "timeline.db"), { readOnly: true });
  using archive = new DatabaseSync(join(destination.stateRoot, "files", "imported-history.sqlite"), { readOnly: true });
  using diagnostics = new DatabaseSync(join(destination.stateRoot, "dashboard.db"), { readOnly: true });
  const logRows = "SELECT cursor,id,payload_json FROM timeline_events ORDER BY cursor";
  expect(mirror.prepare(logRows).all()).toEqual(archive.prepare(logRows).all());
  expect(diagnostics.prepare("SELECT id FROM debug_events").all()).toEqual([]);
  const companion = backup.manifestPath.replace(/\.manifest\.json$/u, ".timeline.db");
  const original = readFileSync(companion);
  writeFileSync(companion, "tampered log backup");
  await expect(importProfileLibrary(options, lock)).rejects.toThrow(/authority-backup-snapshot-digest-mismatch/u);
  writeFileSync(companion, original);

  const schemaVersion = CURRENT_AUTHORITY_SCHEMA_VERSION + 1;
  writeFileSync(backup.manifestPath, JSON.stringify({ ...backup.manifest, schemaVersion,
    verification: { ...backup.manifest.verification, schemaVersion } }));
  await expect(importProfileLibrary(options, lock)).rejects.toMatchObject({ reason: "source-schema-newer" });

  const machine = acquireEntrypointAdmission(destinationWorkspace, "exclusive", lock);
  try {
    const admission = machine.profiles.admitProfile(binding.profileId);
    try {
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      const database = AuthorityDatabase.open(admission, { path: destination.path, busyTimeoutMs: 250, migrationOwner: "profile-copy-test" },
        systemClock, undefined, undefined, undefined, credentials);
      try {
        expect(database.getMeta()).toMatchObject(binding);
        expect(database.authority.runs.get(queued.envelope.runId)).toBeUndefined();
        const history = database.history.dashboardHistory();
        expect(history.authority.runs.get(queued.envelope.runId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "discarded" });
        expect(history.authority.runs.listNonTerminal()).toEqual([]);
        expect(database.authority.workbooks.catalog().map(entry => entry.name).sort()).toEqual(["Example roster", "Latest workbook"]);
      } finally { database.close(); }
    } finally { admission.release(); }
  } finally { machine.release(); }
  expect(source.database.getMeta().authorityGeneration).toBe(generation);
  expect(binding.installationId).not.toBe(source.admission.profileBinding.installationId);
});

it.each(["timeline", "dashboard"])("refuses to refresh a copy whose %s sidecar is missing", async name => {
  const source = await openCurrentWorld();
  const targetWorkspace = workspace();
  const destination = await createBoundProfileFixture({ workspace: targetWorkspace });
  cleanups.push(() => destination.close());
  await takeBackup(source);
  await destination.closeController();
  const lock = await acquireRuntimeLifetimeLock(0);
  cleanups.push(() => lock.close());
  const options = { sourceWorkspace: source.workspace, targetWorkspace, sourceProfile: source.admission.profileBinding.profileId };
  await importProfileLibrary(options, lock);
  const historyPath = join(destination.stateRoot, "files", "imported-history.sqlite");
  const previousHistory = readFileSync(historyPath);
  const sidecar = join(destination.stateRoot, `${name}.db`);
  rmSync(sidecar);
  await expect(importProfileLibrary(options, lock)).rejects.toThrow("log-database-file-unsafe");
  expect(existsSync(sidecar)).toBe(false);
  expect(readFileSync(historyPath)).toEqual(previousHistory);
});

it("binds the staging profile before runtime initialization and opens its staging-only credential key", async () => {
  const home = workspace();
  const data = process.platform === "win32" ? home : join(home, "Library", "Application Support");
  const sourceWorkspace = join(data, "Relay"), targetWorkspace = join(data, "Relay-staging");
  for (const path of [sourceWorkspace, targetWorkspace]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const source = await openCurrentWorld({ workspace: sourceWorkspace });
  await takeBackup(source);
  const destination = await createBoundProfileFixture({ workspace: targetWorkspace });
  cleanups.push(() => destination.close());
  const { installationId, profileId } = destination.admission.profileBinding;
  const account = `Relay:${installationId}:${profileId}`;
  const env = credentialKeychainTestEnvironment({ ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home });
  env.RELAY_TEST_KEYCHAIN = JSON.stringify(FakeKeyringEntry.snapshot()
    .map(([name, key]) => [name === account ? `Relay:staging:${installationId}:${profileId}` : name, key]));
  env.RELAY_RUNTIME_PROFILE = "production";
  await destination.closeController();

  const preload = join(home, "profile-copy-preload.mjs");
  writeFileSync(preload, `
    import assert from "node:assert/strict";
    import childProcess from "node:child_process";
    import os from "node:os";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    registerHooks({ load(url, context, nextLoad) {
      if (url.endsWith("/src/backend/app/config/runtime-isolation.ts")) {
        assert.equal(process.env.RELAY_RUNTIME_PROFILE, "staging", "profile when runtime isolation loads");
        process.stdout.write("runtime isolation loaded with staging profile\\n");
      }
      return nextLoad(url, context);
    } });
    const user = os.userInfo();
    os.userInfo = () => ({ ...user, homedir: process.env.HOME });
    childProcess.execSync = command => {
      if (command !== "npm ci") throw new Error("Unexpected shell command in profile copy fixture");
    };
    childProcess.execFileSync = (command, args) => {
      if (command === "npm" && args[0] === "ci") return;
      if (command !== "git") throw new Error("Unexpected command in profile copy fixture");
      return args[2] === "rev-parse" ? "0123abc" : "";
    };
    syncBuiltinESMExports();
  `);
  const entry = fileURLToPath(new URL("../../../scripts/profiles/profile-copy.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, entry, "staging", "--source-person",
    source.admission.profileBinding.profileId], { env, encoding: "utf8", timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("runtime isolation loaded with staging profile\n");
  expect(result.stdout).toContain("workbooks: 0 created, 0 refreshed, 0 unchanged, 0 kept local");
  expect(result.stdout).toContain("backend 3941, frontend 5175");
  expect(result.stdout).toContain(`start: npm run dashboard   (in ${join(home, "Projects", "hr-relay-staging")})\n`);
  expect(result.stdout).toContain("Relay-staging");
});

it("follows the two environment branches and fetches from origin", () => {
  const calls: string[][] = [];
  const git: Git = args => { calls.push([...args]); return ""; };
  expect(resolveSourceRef("staging", git)).toBe("origin/staging");
  expect(resolveSourceRef("development", git)).toBe("origin/development");
  expect(calls).toEqual([["fetch", "--prune", "origin"], ["fetch", "--prune", "origin"]]);
});

it("refuses before touching Git while the copy dashboard holds its lifetime lock", async () => {
  const root = workspace(), held = await acquireRuntimeLifetimeLock(0);
  cleanups.push(() => held.close());
  const git: Git = () => { throw new Error("unexpected Git call"); };
  await expect(runProfileCopy({
    profile: "staging", repository: root, copyPath: join(root, "copy"), sourceWorkspace: join(root, "prod"),
    targetWorkspace: join(root, "staging"), git, acquire: () => acquireRuntimeLifetimeLock(held.port),
  })).rejects.toThrow("profile-running");
});

it.each(["staging", "development"] as const)("records %s on the prepared worktree and reports the start command", async profile => {
  const root = initGitCheckout(profile);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const copyPath = join(root, "copy");
  const git: Git = args => args[0] === "fetch" ? "" : gitInCheckout(root, args);
  mkdirSync(join(root, "scripts", "dev"), { recursive: true });
  writeFileSync(join(root, "scripts", "dev", "checkout-profile.ts"), "export {};\n");
  git(["add", "scripts"]);
  git(["commit", "-m", "add branch launcher"]);
  const sha = git(["rev-parse", "HEAD"]);
  git(["update-ref", `refs/remotes/origin/${profile}`, sha]);
  const install = vi.fn();
  const result = await runProfileCopy({
    profile, repository: root, copyPath, sourceWorkspace: join(root, "prod"),
    targetWorkspace: join(root, profile), git, acquire: () => acquireRuntimeLifetimeLock(0), install,
  });
  expect(gitInCheckout(copyPath, ["rev-parse", "HEAD"])).toBe(sha);
  expect(gitInCheckout(copyPath, ["config", "--worktree", "--get", "relay.profileBranch"])).toBe(profile);
  expect(existsSync(join(root, ".git", "config.worktree"))).toBe(false);
  expect(install).toHaveBeenCalledExactlyOnceWith(copyPath);
  expect(result).toContain(`origin/${profile} @ ${sha}`);
  expect(result).toContain("start: npm run dashboard");
});

it("refuses a target ref without the branch launcher before creating its worktree", async () => {
  const root = initGitCheckout("staging");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const git: Git = args => args[0] === "fetch" ? "" : gitInCheckout(root, args);
  git(["update-ref", "refs/remotes/origin/staging", "HEAD"]);
  const copyPath = join(root, "copy");
  const install = vi.fn();
  await assert.rejects(runProfileCopy({
    profile: "staging", repository: root, copyPath, sourceWorkspace: join(root, "prod"),
    targetWorkspace: join(root, "staging"), git, acquire: () => acquireRuntimeLifetimeLock(0), install,
  }), { name: "ProfileCopyRefusedError", message: /branch-launcher-missing: origin\/staging/u });
  expect(existsSync(copyPath)).toBe(false);
  expect(install).not.toHaveBeenCalled();
});
