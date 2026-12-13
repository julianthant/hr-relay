import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { createCredentialKeyCustody, CredentialKeyCustodyError, type CredentialSecretStore } from "../../../../src/backend/storage/configuration/credential-key-custody.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../../src/backend/storage/configuration/duo-signing.js";
import { credentialKeychainTestEnvironment, FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";

function fixture() {
  const entries = new Map<string, string>();
  const store: CredentialSecretStore = { get: account => entries.get(account) ?? null,
    set: (account, secret) => { entries.set(account, secret); }, delete: account => { entries.delete(account); } };
  const identity = { installationId: randomUUID(), profileId: randomUUID(), keyId: randomUUID() };
  return { entries, store, identity, custody: createCredentialKeyCustody(store) };
}

it("proves an uninitialized native account is absent without changing an existing key", () => {
  const f = fixture();
  f.custody.assertAbsent(f.identity);
  assert.equal(f.entries.size, 0);
  const metadata = f.custody.create(f.identity, () => {}), before = [...f.entries];
  assert.throws(() => f.custody.assertAbsent(f.identity), { code: "CREDENTIAL_KEYCHAIN_MISMATCH" });
  assert.deepEqual([...f.entries], before);
  f.custody.delete(metadata);
  f.custody.assertAbsent(f.identity);
});

it("creates and reads exactly 32 random bytes under the installation/profile account, without a secret in metadata", () => {
  const f = fixture(), metadata = f.custody.create(f.identity, () => {});
  assert.deepEqual([...f.entries.keys()], [`${f.identity.installationId}:${f.identity.profileId}`]);
  const key = f.custody.read(metadata);
  assert.equal(Buffer.from(key.key, "base64").length, 32);
  assert.equal(JSON.stringify(metadata).includes(key.key), false);
  assert.equal("key" in metadata, false);
  assert.equal(key.keyId, f.identity.keyId);
  assert.throws(() => f.custody.create(f.identity, () => {}), { code: "CREDENTIAL_KEYCHAIN_MISMATCH" });
});

it("refuses missing, foreign and substituted entries without generating a replacement", () => {
  const f = fixture(), metadata = f.custody.create(f.identity, () => {}), original = f.custody.read(metadata).key;
  f.entries.clear();
  assert.throws(() => f.custody.read(metadata), { code: "CREDENTIAL_KEYCHAIN_MISSING" });
  assert.equal(f.entries.size, 0);
  f.entries.set(`${f.identity.installationId}:${f.identity.profileId}`, Buffer.alloc(32, 7).toString("base64"));
  assert.throws(() => f.custody.read(metadata), { code: "CREDENTIAL_KEYCHAIN_MISMATCH" });
  assert.throws(() => f.custody.read({ ...metadata, installationId: randomUUID() }), { code: "CREDENTIAL_KEYCHAIN_MISSING" });
  f.entries.set(`${f.identity.installationId}:${f.identity.profileId}`, original.slice(1));
  assert.throws(() => f.custody.read(metadata), { code: "CREDENTIAL_KEYCHAIN_MISMATCH" });
});

it("deletes only the bound entry and verifies absence, including repeated deletion", () => {
  const f = fixture(), metadata = f.custody.create(f.identity, () => {}), other = { ...f.identity, profileId: randomUUID() };
  f.custody.create(other, () => {});
  f.custody.delete(metadata); f.custody.delete(metadata);
  assert.equal(f.entries.size, 1);
  assert.throws(() => f.custody.read(metadata), { code: "CREDENTIAL_KEYCHAIN_MISSING" });
});

it("redacts OS errors and refuses unproved mutation readbacks", () => {
  const f = fixture(), secretError = new Error("synthetic-secret-must-not-escape");
  const unavailable = createCredentialKeyCustody({ ...f.store, get: () => { throw secretError; } });
  assert.throws(() => unavailable.create(f.identity, () => {}), (error: unknown) => error instanceof CredentialKeyCustodyError
    && error.code === "CREDENTIAL_KEYCHAIN_UNAVAILABLE" && !String(error).includes(secretError.message) && error.cause === undefined);
  assert.throws(() => createCredentialKeyCustody({ ...f.store, set: () => { throw secretError; } }).create(f.identity, () => {}), { code: "CREDENTIAL_KEYCHAIN_UNCERTAIN" });
  const metadata = f.custody.create(f.identity, () => {});
  assert.throws(() => createCredentialKeyCustody({ ...f.store, delete: () => undefined }).delete(metadata), { code: "CREDENTIAL_KEYCHAIN_UNCERTAIN" });
});

it("passes only the fake keychain into a child with a stripped environment", () => {
  const account = randomUUID(), entry = new FakeKeyringEntry("Relay", account);
  entry.setPassword("synthetic-child-key");
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
      'import { Entry } from "@napi-rs/keyring"; process.stdout.write(new Entry("Relay", process.argv[1]).getPassword() === "synthetic-child-key" ? "matched" : "mismatch");', account],
    { encoding: "utf8", env: credentialKeychainTestEnvironment({}) });
    assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "matched");
  } finally { entry.deletePassword(); }
});

it("keeps bound copy sign-in keys in the fixture workspace without opening the OS keychain", async () => {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "relay-fixture-keychain-test-"));
  const account = randomUUID();
  const get = vi.spyOn(FakeKeyringEntry.prototype, "getPassword");
  const set = vi.spyOn(FakeKeyringEntry.prototype, "setPassword");
  const remove = vi.spyOn(FakeKeyringEntry.prototype, "deletePassword");
  try {
    vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
    vi.resetModules();
    const { useCopySigninFixtureWorkspace } = await import("../../../../src/backend/app/config/runtime-isolation.js");
    useCopySigninFixtureWorkspace(workspace);
    const { selectedCredentialSecretStore } = await import("../../../../src/backend/storage/configuration/credential-key-custody.js");
    const store = selectedCredentialSecretStore();
    store.set(account, "synthetic-key");
    const file = join(workspace, ".tracker", "fixture-keychain", createHash("sha256").update(account).digest("hex"));
    assert.equal(readFileSync(file, "utf8"), "synthetic-key");
    assert.equal(store.get(account), "synthetic-key");
    store.delete(account);
    assert.equal(store.get(account), null);
    assert.deepEqual([get.mock.calls, set.mock.calls, remove.mock.calls], [[], [], []]);
  } finally {
    get.mockRestore();
    set.mockRestore();
    remove.mockRestore();
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("lets a disposable copy read the source key but refuses write and delete attempts", async () => {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "relay-upgrade-keychain-test-"));
  const { identity } = fixture();
  const account = `development:${identity.installationId}:${identity.profileId}`;
  const entry = new FakeKeyringEntry("Relay", account);
  const original = Buffer.alloc(32, 7).toString("base64");
  entry.setPassword(original);
  try {
    writeFileSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER), "", { mode: 0o600 });
    vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
    vi.stubEnv("RELAY_DISPOSABLE_PROFILE_WORKSPACE", workspace);
    vi.resetModules();
    const { credentialKeyCustody, selectedCredentialSecretStore } = await import("../../../../src/backend/storage/configuration/credential-key-custody.js");
    const store = selectedCredentialSecretStore();
    const metadata = { ...identity, schemaVersion: 2, keyDigest: createHash("sha256").update(Buffer.from(original, "base64")).digest("hex") };
    assert.equal(store.get(account), original);
    assert.throws(() => store.set(account, "replacement"), { code: "CREDENTIAL_KEYCHAIN_READ_ONLY" });
    assert.throws(() => credentialKeyCustody.delete(metadata), { code: "CREDENTIAL_KEYCHAIN_READ_ONLY" });
    assert.equal(store.get(account), original);
    assert.equal(entry.getPassword(), original);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    entry.deletePassword();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("lets a validated branch read the source key but refuses write and delete attempts", async () => {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "relay-branch-keychain-test-"));
  const { identity } = fixture();
  const account = `development:${identity.installationId}:${identity.profileId}`;
  const entry = new FakeKeyringEntry("Relay", account);
  const original = Buffer.alloc(32, 9).toString("base64");
  entry.setPassword(original);
  try {
    vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
    vi.resetModules();
    vi.doMock("../../../../src/backend/app/config/launch-workspace.js", async actual => ({
      ...await actual<typeof import("../../../../src/backend/app/config/launch-workspace.js")>(),
      runtimeBranch: { id: randomUUID(), workspace, binding: { branch: "task/demo", profile: "development", folder: "branch-task-demo",
        backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 } },
    }));
    const { credentialKeyCustody, selectedCredentialSecretStore } = await import("../../../../src/backend/storage/configuration/credential-key-custody.js");
    const store = selectedCredentialSecretStore();
    const metadata = { ...identity, schemaVersion: 2, keyDigest: createHash("sha256").update(Buffer.from(original, "base64")).digest("hex") };
    assert.equal(store.get(account), original);
    assert.throws(() => store.set(account, "replacement"), { code: "CREDENTIAL_KEYCHAIN_READ_ONLY" });
    assert.throws(() => credentialKeyCustody.delete(metadata), { code: "CREDENTIAL_KEYCHAIN_READ_ONLY" });
    assert.equal(entry.getPassword(), original);
  } finally {
    vi.doUnmock("../../../../src/backend/app/config/launch-workspace.js");
    vi.unstubAllEnvs();
    vi.resetModules();
    entry.deletePassword();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("isolates identical credential identities across all runtime profiles", () => {
  const f = fixture(), production = f.custody.create(f.identity, () => {});
  for (const profile of ["staging", "development"] as const) {
    const isolated = createCredentialKeyCustody(f.store, profile);
    assert.throws(() => isolated.read(production), { code: "CREDENTIAL_KEYCHAIN_MISSING" });
    isolated.delete(production);
    const metadata = isolated.create(f.identity, () => {});
    assert.notEqual(isolated.read(metadata).key, f.custody.read(production).key);
  }
  assert.equal(f.entries.size, 3);
});
