import { Entry } from "@napi-rs/keyring";
import assert from "node:assert/strict";
import * as startup from "../../../src/backend/app/composition/startup-person-stores.js";
import { createProfileSessionPorts } from "../../../src/backend/profiles/profile-session.js";
import { osCredentialSecretStore } from "../../../src/backend/storage/configuration/credential-key-custody.js";
import { createHistoricalIncompleteProfileFixture } from "../../support/fixtures/storage/historical-incomplete-profile-fixture.js";
import { FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { importProfileLibrary } from "../../../scripts/profiles/profile-copy.js";
import { runBranchCopy } from "../../../scripts/profiles/branch-copy.js";
import { assertProfileBrowserRoot } from "../../../src/backend/app/composition/profile-credential-inventory.js";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { activeSettingsConfig } from "../../../src/backend/runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { readProfileDatabaseBinding } from "../../../src/backend/storage/sqlite/profile-local-databases.js";
import { WORKBOOK_RUN_VERSIONS_MIGRATION } from "../../../src/backend/storage/sqlite/workbook-migrations.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, QUEUE_FACTS_SCHEMA_VERSION } from "../../../src/models/config/authority-schema-versions.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";
import { restoreSchema59WorkbookLayout } from "../../support/fixtures/storage/workbook-library-layout.js";
import { createBoundProfileFixture, prepareUnenrolledPredecessor } from "../../support/helpers/admission-fixture.js";
import { storageTree } from "../../support/helpers/integration/storage-recovery-fixture.js";
import { rebindControlWorkspace, rehearsalControlFiles } from "../../../scripts/verify/prelogin-rehearsal.js";
import { branchProfilesRoot, currentApplicationDataHostFacts, installedApplicationDataWorkspace, validateSeededStoreDirectory as validatePreviewStoreDirectory } from "../../../src/backend/app/config/launch-workspace.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { branchProfilePorts, BranchProfileSchema, runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const homeDirectory = realpathSync(mkdtempSync(join(tmpdir(), "branch-copy-")));
  homes.push(homeDirectory);
  const host = process.platform === "win32"
    ? { platform: "win32", localAppData: homeDirectory } as const
    : { platform: "darwin", homeDirectory } as const;
  const source = installedApplicationDataWorkspace(host, "development");
  mkdirSync(source, { recursive: true, mode: 0o700 });
  const root = join(dirname(source), "Relay-branches");
  const registry = join(root, "registry.json");
  const options = { host, branch: "task/one", remove: false, acquire: () => acquireRuntimeLifetimeLock(0) };
  return { source, root, registry, options };
}

function openProfile(person: RuntimeAdmission) {
  const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
  return AuthorityDatabase.open(person, { path: join(person.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "branch-copy-test" },
    { clock: systemClock, credentials });
}

function restoreSchema64(profile: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  prepareUnenrolledPredecessor(profile.machine, profile.admission.profileBinding.profileId);
  using database = new DatabaseSync(profile.path);
  database.exec("BEGIN EXCLUSIVE");
  restoreSchema59WorkbookLayout(database);
  for (const statement of WORKBOOK_RUN_VERSIONS_MIGRATION.statements) database.exec(statement);
  database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(QUEUE_FACTS_SCHEMA_VERSION);
  database.exec(`PRAGMA user_version=${String(QUEUE_FACTS_SCHEMA_VERSION)}; COMMIT`);
}

async function stoppedSource(reason: "shutdown" | "update" = "shutdown", predecessor = false) {
  const setup = fixture();
  const profile = await createBoundProfileFixture({ workspace: setup.source });
  try {
    const { stateRoot, artifactRoot } = profile.admission;
    const database = openProfile(profile.admission);
    try {
      const resolved = resolveConfigWithProvenance({}, { primaryDisplay: null }, systemClock, { stateRoot, artifactRoot });
      const active = database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, ...resolved });
      database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, configFingerprint: active.configFingerprint } });
      database.authority.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: active.generation, reason });
      expect(activeSettingsConfig(database.authority).paths.browserProfileRoot).toBe(join(stateRoot, "browsers"));
    } finally { database.close(); }
    if (predecessor) restoreSchema64(profile);
    return { ...setup, profileId: profile.admission.profileBinding.profileId, path: profile.path };
  } finally { await profile.closeController(); }
}

async function pendingLogout(workspace: string) {
  const profile = await createBoundProfileFixture({ workspace });
  let database: AuthorityDatabase | undefined, person: RuntimeAdmission | undefined;
  const { session, settlement } = createProfileSessionPorts({
    machineRoot: profile.machine.stateRoot, admission: profile.machine, clock: systemClock,
    activity: { hasUnquiescedWork: () => true },
    prepareLogout: () => {
      assert.ok(database);
      return { source: database.logout.capturePendingLogoutSource(), intentFailed(error) { throw error; } };
    },
  });
  try {
    const active = session.openInstallationPerson({ at: systemClock.now().toISOString() });
    assert.ok(active.state === "active");
    person = profile.machine.profiles.admitProfile(profile.admission.profileBinding.profileId);
    database = openProfile(person);
    const pending = settlement.beginErasure(active.token, { at: systemClock.now().toISOString() });
    assert.ok(pending.state === "cancelling" && pending.operationId);
  } finally {
    database?.close();
    person?.release();
    session.close();
    await profile.closeController();
  }
}

async function expectReadOnlyRefusal({ source, root, registry, options }: ReturnType<typeof fixture>, code: string) {
  const before = storageTree(source);
  const set = vi.spyOn(FakeKeyringEntry.prototype, "setPassword");
  const remove = vi.spyOn(FakeKeyringEntry.prototype, "deletePassword");
  try {
    await expect(runBranchCopy(options)).rejects.toThrow(code);
    expect(set.mock.calls.length).toBe(0);
    expect(remove.mock.calls.length).toBe(0);
    expect(storageTree(source)).toEqual(before);
    expect(existsSync(join(root, "branch-task-one"))).toBe(false);
    expect(existsSync(registry)).toBe(false);
  } finally {
    set.mockRestore();
    remove.mockRestore();
  }
}

it("refuses a pending logout without deleting the development key", async () => {
  assert.equal(Entry, FakeKeyringEntry);
  const setup = fixture();
  await pendingLogout(setup.source);
  await expectReadOnlyRefusal(setup, "branch-copy-credential-recovery-required");
});

it("refuses legacy inline credentials without creating a development key", async () => {
  assert.equal(Entry, FakeKeyringEntry);
  const setup = fixture();
  const legacy = await createHistoricalIncompleteProfileFixture({ keyFormat: "inline" });
  try {
    renameSync(join(legacy.workspace, ".tracker"), join(setup.source, ".tracker"));
    rebindControlWorkspace(setup.source, setup.source);
    assert.ok(new FakeKeyringEntry("Relay", legacy.nativeKeyAccount).deletePassword());
    await expectReadOnlyRefusal(setup, "branch-copy-credential-recovery-required");
  } finally { await legacy.close(); }
});

it("refuses publication even when an upgrade catches both keychain write failures", async () => {
  assert.equal(Entry, FakeKeyringEntry);
  const setup = await stoppedSource();
  const upgrade = vi.spyOn(startup, "upgradeRegisteredPersonStores").mockImplementationOnce(async () => {
    assert.throws(() => osCredentialSecretStore.set("branch-test", "synthetic"));
    assert.throws(() => osCredentialSecretStore.delete("branch-test"));
  });
  try {
    await expectReadOnlyRefusal(setup, "branch-copy-keychain-write-refused");
    expect(upgrade).toHaveBeenCalledOnce();
  } finally { upgrade.mockRestore(); }
});

function checkBranchSettings(person: RuntimeAdmission, workspace: string) {
  const database = openProfile(person);
  try {
    const paths = activeSettingsConfig(database.authority).paths;
    assertProfileBrowserRoot(person, paths.browserProfileRoot);
    expect(paths.browserProfileRoot).toBe(join(person.stateRoot, "browsers"));
    expect(paths.downloadsDir.startsWith(workspace)).toBe(true);
    expect(paths.duoExtensionDir).toBe(resolveConfigWithProvenance({}, { primaryDisplay: null }).config.paths.duoExtensionDir);
    expect(database.authority.runs.get(QUEUED_RUN.envelope.runId)?.lifecycle.state).toBe("queued");
  } finally { database.close(); }
}

it("opens a branch with its own browser root and preserves the stopped source and queued run", async () => {
  const { root, options, profileId, path } = await stoppedSource();
  const before = readFileSync(path);
  await runBranchCopy(options);
  expect(readFileSync(path).equals(before)).toBe(true);
  const workspace = join(root, "branch-task-one");
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      expect(machine.readProfileRegistry().activeProfileId).toBe(profileId);
      const person = machine.profiles.admitProfile(profileId);
      try {
        checkBranchSettings(person, workspace);
      } finally { person.release(); }
    } finally { machine.release(); }
  } finally { await lock.close(); }
});

it("upgrades only the branch when the stopped source uses schema 64", async () => {
  const { source, root, options, path } = await stoppedSource("shutdown", true);
  expect(readProfileDatabaseBinding(path).schemaVersion).toBe(QUEUE_FACTS_SCHEMA_VERSION);
  const before = storageTree(source);
  await runBranchCopy(options);
  const copy = join(root, "branch-task-one", relative(source, path));
  expect(readProfileDatabaseBinding(copy).schemaVersion).toBe(CURRENT_AUTHORITY_SCHEMA_VERSION);
  expect(storageTree(source)).toEqual(before);
});

it("leaves no branch or registration when development has no active workspace", async () => {
  const { source, root, registry, options } = fixture();
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(source, "exclusive", lock);
    try { expect(machine.readProfileRegistry().activeProfileId).toBeNull(); }
    finally { machine.release(); }
  } finally { await lock.close(); }
  await expect(runBranchCopy(options)).rejects.toThrow("branch-copy-active-workspace-required");
  expect(existsSync(join(root, "branch-task-one"))).toBe(false);
  expect(existsSync(registry)).toBe(false);
});

it("removes the unpublished branch and preserves the registry when settings admission is held", async () => {
  const { root, registry, options, path } = await stoppedSource("update");
  const before = readFileSync(path);
  mkdirSync(root);
  const bytes = '{"schemaVersion":1,"profiles":[]}';
  writeFileSync(registry, bytes);
  await expect(runBranchCopy(options)).rejects.toThrow("branch-copy-admission-held");
  expect(existsSync(join(root, "branch-task-one"))).toBe(false);
  expect(readFileSync(registry, "utf8")).toBe(bytes);
  expect(readFileSync(path).equals(before)).toBe(true);
});

it("rebinds only the clone, preserves repeat data and frees a stopped branch's block", async () => {
  const { source, root, registry, options } = await stoppedSource();
  const controls = rehearsalControlFiles.map(file => ({ file, bytes: readFileSync(join(source, file), "utf8") }));
  const first = await runBranchCopy(options);
  const folder = join(root, "branch-task-one");
  expect(first).toContain(folder);
  for (const { file, bytes } of controls) {
    expect(readFileSync(join(source, file), "utf8")).toBe(bytes);
    expect(JSON.parse(readFileSync(join(folder, file), "utf8"))).toEqual({ ...JSON.parse(bytes), workspace: folder });
  }
  const bytes = readFileSync(registry);
  writeFileSync(join(folder, "local"), "saved");
  expect(await runBranchCopy(options)).toBe(first);
  expect(readFileSync(registry)).toEqual(bytes);
  expect(readFileSync(join(folder, "local"), "utf8")).toBe("saved");
  const empty = join(folder, "empty");
  mkdirSync(empty);
  expect(() => validatePreviewStoreDirectory(empty, options.host)).toThrow("storeDirectory");
  await expect(runBranchCopy({ ...options, branch: "task-one" })).rejects.toThrow(/task-one.*task\/one/u);
  const next = await runBranchCopy({ ...options, branch: "task/two" });
  expect(next).toContain(`backend ${String(branchProfilePorts.first + 4)}`);
  await runBranchCopy({ ...options, remove: true });
  expect(existsSync(folder)).toBe(false);
  await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("unregistered");
  expect(await runBranchCopy({ ...options, branch: "next" })).toContain(`backend ${String(branchProfilePorts.first)}`);
});

it("refuses a running source or branch before changing its data", async () => {
  const { options, registry } = await stoppedSource();
  const held = await acquireRuntimeLifetimeLock(0);
  const ports: number[] = [];
  const acquire = (port: number) => { ports.push(port); return acquireRuntimeLifetimeLock(held.port); };
  try {
    await expect(runBranchCopy({ ...options, acquire })).rejects.toThrow("development");
    expect(ports).toEqual([runtimeProfiles.development.lockPort]);
    expect(existsSync(registry)).toBe(false);
    await runBranchCopy(options);
    const bytes = readFileSync(registry);
    await expect(runBranchCopy({ ...options, remove: true, acquire })).rejects.toThrow("profile-running");
    expect(readFileSync(registry)).toEqual(bytes);
  } finally { await held.close(); }
});

it.each(["main", "production", "staging", "development", "../escape"])("refuses branch copy %s", async branch => {
  const { options } = fixture();
  await expect(runBranchCopy({ ...options, branch })).rejects.toThrow("branch-refused");
  await expect(runBranchCopy({ ...options, branch, remove: true })).rejects.toThrow("branch-refused");
});

it.each(["{", '{"schemaVersion":2,"profiles":[]}', '{"schemaVersion":1,"profiles":[],"extra":1}'])("preserves invalid registry %s", async bytes => {
  const { options, registry, root } = fixture();
  mkdirSync(root);
  writeFileSync(registry, bytes);
  await expect(runBranchCopy(options)).rejects.toThrow("registry-invalid");
  expect(readFileSync(registry, "utf8")).toBe(bytes);
});

it("keeps a substituted folder and its registration intact", async () => {
  const { root, registry, options } = await stoppedSource();
  await runBranchCopy(options);
  const bytes = readFileSync(registry);
  const marker = join(root, "branch-task-one", ".relay-branch");
  writeFileSync(marker, "replacement");
  await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("branch-owner-mismatch");
  expect(readFileSync(marker, "utf8")).toBe("replacement");
  expect(readFileSync(registry)).toEqual(bytes);
});

it("refuses an overflowing allocation without rewriting the full registry", async () => {
  const { root, registry, options } = fixture();
  const { first, last } = branchProfilePorts;
  const profiles = Array.from({ length: (last - first + 1) / 4 }, (_, index) => {
    const port = first + index * 4;
    return {
      id: randomUUID(),
      binding: BranchProfileSchema.parse({
        branch: String(index), folder: `branch-${String(index)}`, profile: "development",
        backendPort: port, lockPort: port + 1, launcherLockPort: port + 2, frontendPort: port + 3,
      }),
    };
  });
  mkdirSync(root);
  for (const row of profiles) {
    const folder = join(root, row.binding.folder);
    mkdirSync(folder);
    writeFileSync(join(folder, ".relay-branch"), JSON.stringify(row));
  }
  const bytes = JSON.stringify({ schemaVersion: 1, profiles });
  writeFileSync(registry, bytes);
  await expect(runBranchCopy(options)).rejects.toThrow(`branch-ports-exhausted: ${String(first)}-${String(last)}`);
  expect(readFileSync(registry, "utf8")).toBe(bytes);
});

it.each([{ folder: "../Relay" }, { lockPort: 3943 }, { frontendPort: 18004 }, { profile: "production" }])(
  "rejects an altered launch binding %j before removal", async change => {
    const { options, registry, root } = fixture();
    mkdirSync(root);
    const binding = {
      branch: options.branch, folder: "branch-task-one", profile: "development",
      backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003, ...change,
    };
    const bytes = JSON.stringify({ schemaVersion: 1, profiles: [{ id: randomUUID(), binding }] });
    writeFileSync(registry, bytes);
    await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("registry-invalid");
    expect(readFileSync(registry, "utf8")).toBe(bytes);
  },
);

it("refuses branch library imports before reading source backups or opening the target", async () => {
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const targetWorkspace = join(branchProfilesRoot(currentApplicationDataHostFacts()), "branch-example");
    await expect(importProfileLibrary({
      sourceWorkspace: tmpdir(), targetWorkspace, sourceProfile: randomUUID(),
    }, lock)).rejects.toThrow("destination-not-isolated");
  } finally { await lock.close(); }
});

it.each(["ports", "branch"])("rejects a structurally valid %s substitution on reuse and removal", async field => {
  const { root, registry, options } = await stoppedSource();
  await runBranchCopy(options);
  const original = readFileSync(registry, "utf8");
  const branch = field === "branch" ? "task-one" : options.branch;
  const changed = field === "branch" ? original.replace(options.branch, branch)
    : original.replace(/:1800[0-3]/gu, port => `:${String(Number(port.slice(1)) + 4)}`);
  expect(changed).not.toEqual(original);
  writeFileSync(registry, changed);
  const marker = join(root, "branch-task-one", ".relay-branch");
  const bytes = readFileSync(marker);
  for (const remove of [false, true]) {
    await expect(runBranchCopy({ ...options, branch, remove })).rejects.toThrow("branch-owner-mismatch");
    expect(readFileSync(registry, "utf8")).toBe(changed);
    expect(readFileSync(marker)).toEqual(bytes);
  }
});

it.each(["missing", "stale"])("preserves an orphaned branch when the registry is %s", async kind => {
  const { options, registry, root } = await stoppedSource();
  await runBranchCopy(options);
  const stale = '{"schemaVersion":1,"profiles":[]}';
  if (kind === "missing") rmSync(registry);
  else writeFileSync(registry, stale);
  await expect(runBranchCopy({ ...options, branch: "second" })).rejects.toThrow("branch-registry-mismatch");
  expect(existsSync(join(root, "branch-task-one", ".relay-branch"))).toBe(true);
  expect(existsSync(join(root, "branch-second"))).toBe(false);
  if (kind === "missing") expect(existsSync(registry)).toBe(false);
  else expect(readFileSync(registry, "utf8")).toBe(stale);
});

it("retains the owner and ports through a failed deletion until removal succeeds on retry", async () => {
  const { options, root, registry } = await stoppedSource();
  await runBranchCopy(options);
  const folder = join(root, "branch-task-one");
  const marker = join(folder, ".relay-branch");
  const owner = readFileSync(marker);
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(rmSync).mockImplementation((path, flags) => {
    if (String(path).endsWith(".tracker") || String(path).includes(".removing-")) throw new Error("file locked");
    actual.rmSync(path, flags);
  });
  try {
    await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("file locked");
  } finally { vi.mocked(rmSync).mockRestore(); }
  expect(readFileSync(marker)).toEqual(owner);
  expect(existsSync(join(folder, DISPOSABLE_PROFILE_CLONE_MARKER))).toBe(true);
  expect(readFileSync(registry, "utf8")).toContain(options.branch);
  await expect(runBranchCopy(options)).rejects.toThrow("removal-pending");
  expect(await runBranchCopy({ ...options, branch: "second" })).toContain("backend 18004");
  await runBranchCopy({ ...options, remove: true });
  expect(existsSync(folder)).toBe(false);
  expect(await runBranchCopy({ ...options, branch: "third" })).toContain("backend 18000");
});
