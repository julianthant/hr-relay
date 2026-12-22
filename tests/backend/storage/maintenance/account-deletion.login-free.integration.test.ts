import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import nativeFs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { AccountDeletionSchema } from "../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { accountDeletionInstallation, insertUnresolvedWrite, interruptDirectorySync, syntheticProcessCensus } from "../../../support/helpers/backend/account-deletion-installation.js";

async function loginFreeInstallation() {
  const f = await accountDeletionInstallation();
  onTestFinished(() => f.close());
  syntheticProcessCensus();
  const setup = () => f.runtime.storage.session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
  const active = setup();
  assert.equal(active.state, "active");
  assert.equal(f.machine.readProfileRegistry().profiles[0]?.registration.workspace, true);
  const backup = await f.retainBackup(active);
  const operation = await f.logOut(active);
  const journal = join(f.workspace, ".tracker", "control", "account-deletion.json");
  const root = join(f.machine.stateRoot, "profiles", active.profileId);
  const key = `Relay:${f.machine.locator.installationId}:${active.profileId}`;
  const hasKey = () => FakeKeyringEntry.snapshot().some(([account]) => account === key);
  assert.equal(hasKey(), true);
  return { f, setup, active, operation, backup, journal, root, hasKey };
}

it("erases a login-free workspace and opens a fresh workspace", async () => {
  const { f, setup, active, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount("foreign"), { code: "PROFILE_SESSION_STALE" });
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), true);
  f.runtime.storage.settlement.deleteLoggedOutAccount(operation);
  assert.equal(hasKey(), false);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  const next = setup();
  assert.equal(next.state, "active");
  assert.notEqual(next.profileId, active.profileId);
});

it("resumes login-free erasure after interruption with a verified backup", async () => {
  const { f, operation, backup, journal, root, hasKey } = await loginFreeInstallation();
  const unlink = nativeFs.unlinkSync;
  const stop = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    if (String(path) === backup) throw new Error("synthetic erasure interruption");
    unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" }); }
  finally {
    stop.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(hasKey(), false);
  assert.equal(existsSync(backup), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.equal(plan.pending, true);
  assert.equal("priorVerifiers" in plan, false);
  assert.equal("verifiers" in plan, false);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it.each(["root", "head", "registry"] as const)("syncs the already applied %s erase step before advancing recovery", async boundary => {
  const { f, active, operation, journal, root, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const entry = { root, head: join(machine, "credential-keys", `${active.profileId}.json`), registry: join(machine, "profiles.json") }[boundary];
  const before = boundary === "registry" ? readFileSync(entry) : undefined;
  const effectVisible = () => before === undefined ? !existsSync(entry) : !readFileSync(entry).equals(before);
  const failure = new Error("synthetic directory sync interruption");
  const restore = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
      error => error instanceof Error && error.cause instanceof Error && error.cause.cause === failure);
  } finally { restore(); }
  assert.equal(effectVisible(), true);
  assert.equal(hasKey(), false);
  const captured = readFileSync(journal);
  const witnessPath = join(dirname(journal), "profile-registry.json");
  const witness = readFileSync(witnessPath);
  const plan = AccountDeletionSchema.parse(JSON.parse(captured.toString("utf8")));
  assert.equal(plan.pending, boundary !== "registry");
  assert.equal(plan.credentialCursor, { root: 0, head: 1, registry: 2 }[boundary]);
  const restoreReplay = interruptDirectorySync(dirname(entry), effectVisible, failure);
  try {
    await assert.rejects(f.restart(), error => error instanceof Error && error.cause === failure);
  } finally { restoreReplay(); }
  assert.deepEqual(readFileSync(journal), captured);
  assert.deepEqual(readFileSync(witnessPath), witness);
  await f.restart();
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(root), false);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it.each(["operation", "head-value"] as const)("refuses changed %s evidence before current-format recovery removes the key", async change => {
  const { f, active, operation, journal, root, backup, hasKey } = await loginFreeInstallation();
  const machine = join(f.machine.stateRoot, "machine");
  const head = join(machine, "credential-keys", `${active.profileId}.json`);
  const pending = join(machine, "credential-operations", `${active.profileId}.json`);
  const failure = new Error("synthetic journal publication interruption");
  const restore = interruptDirectorySync(dirname(journal), () => existsSync(journal), failure);
  try {
    assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation), error => error instanceof Error && error.cause === failure);
  } finally { restore(); }
  assert.equal(hasKey(), true);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(journal, "utf8")));
  assert.deepEqual([plan.cursor, plan.credentialCursor, plan.pending], [0, 0, false]);
  if (change === "operation") {
    mkdirSync(dirname(pending), { recursive: true, mode: 0o700 });
    writeFileSync(pending, "{}", { mode: 0o600, flag: "wx" });
  } else {
    const changed = AccountDeletionSchema.parse({ ...plan, head: { ...plan.head, key: { ...plan.head.key, keyId: plan.operationId } } });
    assert.notEqual(changed.head.key.keyId, plan.head.key.keyId);
    writeFileSync(journal, JSON.stringify(changed));
  }
  const captured = readFileSync(journal);
  const profile = fixedLayoutEntries(root);
  const headBytes = readFileSync(head);
  const registry = readFileSync(join(machine, "profiles.json"));
  await assert.rejects(f.restart(),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-credentials-changed");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.deepEqual(fixedLayoutEntries(root), profile);
  assert.deepEqual(readFileSync(head), headBytes);
  assert.deepEqual(readFileSync(join(machine, "profiles.json")), registry);
  assert.deepEqual(readFileSync(journal), captured);
  if (change === "operation") assert.equal(readFileSync(pending, "utf8"), "{}");
});

it("preserves the login-free profile and backup while a write is unresolved", async () => {
  const { f, operation, root, backup, journal, hasKey } = await loginFreeInstallation();
  const database = new DatabaseSync(join(root, "state.db"));
  try { insertUnresolvedWrite(database); }
  finally { database.close(); }
  assert.throws(() => f.runtime.storage.settlement.deleteLoggedOutAccount(operation),
    error => error instanceof Error && error.cause instanceof Error && error.cause.message === "account-deletion-unresolved-write");
  assert.equal(hasKey(), true);
  assert.equal(existsSync(backup), true);
  assert.equal(existsSync(journal), false);
});
