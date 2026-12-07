import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync,linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,expect,it } from "vitest";
import { RuntimeAdmission, acquireInitialRuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../../../src/backend/storage/admission/admission-identity.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";

const roots: string[] = [];
function fixture(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-admission-")));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("binds a synthetic capability to one temp fixture and revokes it", () => {
  const root = fixture();
  const path = join(root, "state.db");
  const admission = RuntimeAdmission.issue.syntheticFixture(path);
  expect(Object.isFrozen(admission)).toBe(true);
  expect(admission.stateRoot).toBe(root);
  expect(() => admission.checks.assertAuthorityDatabase(path)).not.toThrow();
  expect(() => admission.checks.assertAuthorityDatabase(join(root, "other.db"))).toThrow(/outside admission/u);
  expect(Reflect.set(admission, "assertLive", () => undefined)).toBe(false);
  admission.release();
  expect(() => requireRuntimeAdmission(admission)).toThrow(/released admission/u);
});

it("rejects symlinked and hard-linked fixture databases before issuance", () => {
  const root = fixture();
  const external = fixture();
  const target = join(external, "external.sqlite");
  writeFileSync(target, "synthetic");
  const linked = join(root, "state.db");
  symlinkSync(target, linked);
  expect(() => RuntimeAdmission.issue.syntheticFixture(linked)).toThrow(/unsafe synthetic fixture database/u);
  rmSync(linked);
  linkSync(target, linked);
  expect(() => RuntimeAdmission.issue.syntheticFixture(linked)).toThrow(/unsafe synthetic fixture database/u);
});

it("rejects fixture aliases and installation witnesses", () => {
  const root = fixture();
  const external = fixture();
  const alias = join(root, "alias");
  symlinkSync(external, alias);
  expect(() => RuntimeAdmission.issue.syntheticFixture(join(alias, "state.db"))).toThrow(/unsafe synthetic fixture ancestor/u);
  mkdirSync(join(root, ".tracker/control"), { recursive: true });
  expect(() => RuntimeAdmission.issue.syntheticFixture(join(root, "state.db"))).toThrow(/installation witness/u);
});

it("rechecks root shape after a capability was issued", () => {
  const root = fixture();
  const external = fixture();
  const stateRoot = join(root, "state");
  const artifactRoot = join(root, "artifacts");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(artifactRoot, { mode: 0o700 });
  const admission = RuntimeAdmission.issue.syntheticRoots(stateRoot, artifactRoot);
  expect(() => admission.checks.assertStorageRootsSafe()).not.toThrow();
  expect(() => admission.checks.assertStateRoot(stateRoot)).not.toThrow();
  expect(() => admission.checks.assertReadOnlyAuthorityDatabase(":memory:")).not.toThrow();
  expect(() => admission.checks.assertArtifactRoot(artifactRoot)).not.toThrow();
  expect(() => admission.assertWritable()).not.toThrow();
  rmSync(artifactRoot, { recursive: true });
  symlinkSync(external, artifactRoot);
  expect(() => admission.checks.assertStorageRootsSafe()).toThrow(/unsafe synthetic fixture ancestor/u);
  expect(() => admission.checks.assertStateRoot(stateRoot)).toThrow(/unsafe synthetic fixture ancestor/u);
  expect(() => admission.checks.assertReadOnlyAuthorityDatabase(":memory:")).toThrow(/unsafe synthetic fixture ancestor/u);
  expect(() => admission.checks.assertArtifactRoot(artifactRoot)).toThrow(/unsafe synthetic fixture ancestor/u);
  admission.release();
  expect(() => admission.checks.assertStateRoot("relative")).toThrow(/released admission/u);
  expect(() => admission.checks.assertCredentialRead()).toThrow(/released admission/u);
  expect(() => admission.assertWritable()).toThrow(/released admission/u);
  expect(() => admission.checks.assertReadOnlyAuthorityDatabase("relative")).toThrow(/released admission/u);
  expect(() => admission.checks.assertArtifactRoot("relative")).toThrow(/released admission/u);
});

it("limits first-adoption verification to read-only inspection and calls the verifier without a receiver", async () => {
  const workspace = fixture();
  const lifetime = await runtimeLifetimeLock();
  const stateRoot = join(workspace, ".tracker/data");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(stateRoot, "artifacts"), { mode: 0o700 });
  writeFileSync(join(stateRoot, "sentinel.txt"), "synthetic");
  const path = join(stateRoot, "state.db");
  expect(() => acquireInitialRuntimeAdmission(workspace, lifetime, function (this: unknown, _pair, inspection) {
    expect(this).toBeUndefined();
    expect(() => inspection.assertWritable()).toThrow(/adoption inspection is read-only/u);
    expect(() => AuthorityDatabase.open(inspection, { path, busyTimeoutMs: 250, migrationOwner: "unit-test" }))
      .toThrow(/profile-bound-authority-required/u);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(join(stateRoot, "credentials"))).toBe(false);
    throw new Error("verified refusal");
  }, () => { throw new Error("fresh callback must not run for existing data"); })).toThrow(/verified refusal/u);
  expect(existsSync(path)).toBe(false);
});

it("initializes one canonical pending profile with exact identity and refuses a second initialization", async () => {
  const profile = await createBoundProfileFixture({ pending: "storage" });
  try {
    const machineRoot = profile.machine.stateRoot, path = profile.path;
    expect(existsSync(join(machineRoot, "state.db"))).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(() => AuthorityDatabase.open(profile.machine, { path: join(machineRoot, "state.db"), busyTimeoutMs: 250, migrationOwner: "test" })).toThrow(/profile-bound-authority-required/u);
    expect(() => profile.machine.assertProfileRuntime()).toThrow(/profile-bound-authority-required/u);
    expect(() => profile.admission.checks.assertAuthorityDatabase(":memory:")).toThrow(/outside admission/u);
    expect(() => profile.admission.checks.assertArtifactRoot(join(machineRoot, "artifacts", "foreign"))).toThrow(/outside admission/u);
    const claim = profile.machine.readProfileRegistry();
    expect(claim.profiles).toHaveLength(0);
    const pendingClaim = profile.admission.profileBinding.profileId;
    expect(() => { Reflect.apply(profile.machine.profiles.admitProfile.bind(profile.machine), profile.machine, [{ profileId: pendingClaim, phase: "runtime" }]); }).toThrow(/Invalid input: expected string/u);
    AuthorityDatabase.stopped.initializeProfile(profile.admission);
    expect(() => AuthorityDatabase.stopped.initializeProfile(profile.admission)).toThrow(/profile-database-initialization-already-exists/u);
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      expect(raw.prepare("SELECT schema_version,installation_id,profile_id FROM database_states WHERE id=1").get()).toMatchObject({
        schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION, installation_id: profile.machine.locator.installationId, profile_id: profile.admission.profileBinding.profileId,
      });
    } finally { raw.close(); }

  } finally { await profile.close(); }
});

it("publishes the held onboarding draft and replaces setup with issued runtime custody", async () => {
  const ready = await createBoundProfileFixture({ pending: "onboarding" });
  try {
    const setup = ready.admission;
    const profileId = setup.profileBinding.profileId;
    const active = await ready.finish();
    expect(active.profileId).toBe(profileId);
    expect(ready.admission.profileBinding.profileId).toBe(profileId);
    expect(() => setup.assertLive()).toThrow(/released admission/u);
    expect(() => AuthorityDatabase.stopped.initializeProfile(ready.admission)).toThrow(/profile-initialization-authority-required/u);
    expect(ready.machine.readProfileRegistry().profiles[0]?.lifecycle).toBe("ready");
    expect(existsSync(join(ready.workspace, ".tracker/control", "profile-publication.json"))).toBe(false);
    expect(existsSync(join(ready.machine.stateRoot, "state.db"))).toBe(false);
    const database = AuthorityDatabase.open(ready.admission, { path: ready.path, busyTimeoutMs: 250, migrationOwner: "test" });
    try {
      expect(database.getMeta().schemaVersion).toBe(CURRENT_AUTHORITY_SCHEMA_VERSION);
      expect(database.getMeta().profileId).toBe(profileId);
    } finally { database.close(); }
  } finally { await ready.close(); }
});

it("keeps an adopting journal after an empty fresh initializer", async () => {
  const workspace = fixture();
  const lifetime = await runtimeLifetimeLock();
  expect(() => acquireInitialRuntimeAdmission(workspace, lifetime, () => {
    throw new Error("verifier must not see missing database");
  }, () => {})).toThrow(/fresh authority database missing/u);
  expect(existsSync(join(workspace, ".tracker/control", "journal.json"))).toBe(true);
  expect(existsSync(join(workspace, ".tracker/control", "locator.json"))).toBe(false);
  expect(() => acquireInitialRuntimeAdmission(workspace, lifetime, () => {
    throw new Error("not reached");
  }, () => {})).toThrow(/locator missing; offline recovery required/u);
});
