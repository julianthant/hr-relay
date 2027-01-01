import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { z } from "zod";
import { advanceProfileRegistryDocument, LogoutOperationSchema, ProfileRegistryDocumentSchema } from "../../../../src/models/profiles/profile.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { DatabaseSync } from "node:sqlite";
import { requireStoreWitness } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { fixedLayoutBindingEntries, fixedLayoutEntries, fixedLayoutSourceFence, readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { assertRuntimeLifetimeHeld } from "../../../support/helpers/backend/runtime-lifetime.js";
import { legacyLayoutFiles, type checkCompletedRestart } from "../../../support/fixtures/storage/fixed-layout-predecessor.js";

type Restart = Parameters<typeof checkCompletedRestart>[2];

function interruptPublication(point: string, target: string, run: Restart) {
  const machine = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  try { return publishUntilContinuity(point, target, machine); } finally { machine.release(); }
}

function publishUntilContinuity(point: string, target: string, machine: ReturnType<typeof acquireEntrypointAdmission>) {
  const control = join(target, ".tracker", "control"), intent = join(control, "profile-publication.json");
  const before = machine.readProfileRegistry(), row = before.profiles[0];
  assert.ok(row);
  const operation = LogoutOperationSchema.parse({ schemaVersion: 3, operationId: randomUUID(), kind: "logout", phase: "complete",
    profileId: row.profileId, at: row.createdAt, source: { database: { device: 1, inode: 1 } }, sessionGeneration: before.sessionGeneration });
  const mutatingOperation = point === "later operation" || point === "later removal";
  if (point === "later removal") machine.machine.publishProfileOperation(operation);
  const next = advanceProfileRegistryDocument(before, point === "later session" ? { sessionGeneration: before.sessionGeneration + 1, activeProfileId: null } : {});
  const replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
    if (path === join(control, "profile-registry.json") && existsSync(intent)) {
      if (point === "later continuity") replace(source, path);
      throw new Error("interrupt continuity");
    }
    replace(source, path);
  });
  try {
    assert.throws(() => mutatingOperation ? machine.machine.publishProfileOperation(point === "later removal" ? operation.operationId : operation)
      : machine.machine.publishProfileRegistry(before, next), /interrupt continuity/u);
  } finally { stop.mockRestore(); }
  return { intent, operation, mutatingOperation, before, next };
}

async function restartUnchanged(run: Restart, conflict: boolean) {
  await run.renew();
  const evidence = run.evidence();
  if (conflict) await assert.rejects(run.start());
  else await run.start();
  assert.deepEqual(run.evidence(), evidence);
  await assertRuntimeLifetimeHeld(run.lifetime());
}

export async function checkPublication(point: string, target: string, run: Restart) {
  if (logoutCases.includes(point)) return checkLogout(target, run, point);
  if (deletionCases.includes(point)) return checkDeletion(point, target, run);
  const { intent, operation, mutatingOperation, before, next } = interruptPublication(point, target, run);
  assert.ok(existsSync(intent));
  if (point === "later conflict") writeFileSync(join(target, ".tracker", "data", "machine", "profiles.json"), JSON.stringify(before));
  await restartUnchanged(run, point === "later conflict");
  if (point === "later conflict") return;
  const resumed = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  try {
    assert.deepEqual(resumed.readProfileRegistry(), mutatingOperation ? before : next);
    assert.equal(existsSync(intent), false);
    if (mutatingOperation) {
      const path = join(resumed.stateRoot, "machine", "operations", operation.operationId + ".json");
      if (point === "later removal") assert.equal(existsSync(path), false);
      else assert.deepEqual(LogoutOperationSchema.parse(JSON.parse(readFileSync(path, "utf8"))), operation);
    }
  } finally { resumed.release(); }
  await run.renew();
  await run.start();
}

export async function refuseUnsyncedJournal(target: string, run: Restart) {
  const sync = privatePath.fsyncPath;
  const before = run.evidence();
  const fault = vi.spyOn(privatePath, "fsyncPath").mockImplementation((directory, mode) => {
    if (directory === join(target, ".tracker")) throw new Error("journal sync failed");
    sync(directory, mode);
  });
  try { await assert.rejects(run.start(), /journal sync failed/u); } finally { fault.mockRestore(); }
  assert.deepEqual(run.evidence(), before);
  await assertRuntimeLifetimeHeld(run.lifetime());
  await run.renew();
}

const invalidSessions = ["wrong epoch", "wrong selection", "selected done", "selected cancelling", "ready prepared", "ready commit", "wrong epoch with lock", "wrong selection with lock", "ready commit with lock"];
export const logoutCases = ["selected", "revoked", "cancelling", "ready done", "done", "prepared", "commit before", "commit after",
  "stale done", "stale prepared", "stale commit", "selected deletion", ...invalidSessions];

const unsettled = ["selected deletion", "selected", "revoked", "cancelling", "selected cancelling"];
function settlementFor(point: string, baseline: string, stale: string, stoppedAt: string) {
  if (unsettled.includes(point)) return {};
  const phase = point.includes("commit") ? "commit-intent" : point.endsWith("prepared") ? "prepared" : "done";
  const before = ["commit after", "stale prepared", "stale commit"].includes(point) ? stale : baseline;
  const after = point === "commit before" || point.startsWith("stale") ? stale : baseline;
  return { settlement: { phase, before, ...(phase === "prepared" ? {} : { after }), stoppedAt, processId: process.pid, requests: [] } };
}

function publishLogoutSession(registry: ReturnType<typeof createProfileRegistry>, point: string, profileId: string, peerId: string) {
  if (!point.startsWith("selected")) registry.advanceSession(point.startsWith("wrong selection") ? peerId : null);
  if (!["selected", "selected deletion", "selected done", "revoked"].includes(point)) registry.update(profileId, { lifecycle: "cancelling" });
  if (point.startsWith("ready ")) registry.update(profileId, { lifecycle: "ready" });
  if (point.startsWith("wrong epoch")) registry.advanceSession(null);
}

export function seedLayoutLogout(target: string, point: string, lifetime: ReturnType<Restart["lifetime"]>) {
  if (![...logoutCases, "configuring logout", "complete logout"].includes(point)) return;
  const journal = structuredClone(readFixedLayoutIntent(target));
  assert.ok(journal);
  const [first, last] = journal.profiles;
  assert.ok(first && last);
  const root = join(journal.sourceWorkspace, ".tracker"), data = join(root, "data"), control = join(root, "control");
  const database = journal.data.find(row => row.path === "profiles/" + last.profileId + "/state.db");
  assert.ok(database);
  const at = last.snapshot.capturedAt, baseline = last.preAuthorityContentFingerprint, stale = first.preAuthorityContentFingerprint;
  assert.notEqual(stale, baseline);
  const machine = acquireEntrypointAdmission(journal.sourceWorkspace, "exclusive", lifetime);
  try {
    const registry = createProfileRegistry(machine), original = registry.read();
    assert.equal(original.activeProfileId, last.profileId);
    const attempt = point === "selected deletion" ? machine.machine.prepareProfileAccountDeletion(last.profileId, original.sessionGeneration, "not-needed") : undefined;
    attempt?.release();
    last.logout = LogoutOperationSchema.parse({ schemaVersion: 3, kind: "logout", operationId: attempt?.operationId ?? randomUUID(), profileId: last.profileId,
      sessionGeneration: original.sessionGeneration, source: { database: { device: database.device, inode: database.inode } }, at, phase: "admitted",
      ...settlementFor(point, baseline, stale, at) });
    machine.machine.publishProfileOperation(last.logout);
    publishLogoutSession(registry, point, last.profileId, first.profileId);
    assert.deepEqual(machine.machine.readProfileOperations(), [last.logout]);
  } finally { machine.release(); }
  if (point.endsWith("with lock")) writeFileSync(join(control, "stopped-store-" + first.profileId + ".lock"), "peer", { mode: 0o600 });
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify({ ...journal,
    data: fixedLayoutEntries(data), control: fixedLayoutEntries(control) }) + "\n");
  if (point === "selected deletion") return /fixed-layout-source-operation-pending/u;
  if (invalidSessions.includes(point)) return /fixed-layout-logout-session-changed/u;
  if (point.startsWith("stale ")) return /profile-logout-settlement-source-changed/u;
}

async function checkLogout(target: string, run: Restart, point: string) {
  const logout = readFixedLayoutIntent(target)?.profiles[1]?.logout;
  assert.ok(logout);
  assert.equal(logout.settlement === undefined, unsettled.includes(point));
  await restartUnchanged(run, false);
  await initializeRegisteredPersonStores(target, run.lifetime(), { primaryDisplay: null });
  const machine = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  try {
    const registry = machine.readProfileRegistry();
    assert.equal(registry.activeProfileId, null);
    assert.equal(registry.sessionGeneration, logout.sessionGeneration + 1);
    assert.equal(registry.profiles.find(row => row.profileId === logout.profileId)?.lifecycle, "ready");
    assert.deepEqual(machine.machine.readProfileOperations(), []);
    assert.equal(createProfileRegistry(machine).advanceSession(logout.profileId), logout.sessionGeneration + 2);
  } finally { machine.release(); }
  await restartUnchanged(run, false);
}

export function changeLayoutLogout(target: string) {
  const changed = structuredClone(readFixedLayoutIntent(target)), last = changed?.profiles[1];
  assert.ok(last?.logout?.settlement);
  delete last.logout;
  writeFileSync(join(target, ".tracker", "fixed-layout.json"), JSON.stringify(changed) + "\n");
}

export const movePrefixes = ["prefix moving stage", "prefix data", "prefix directory", "prefix fence", "prefix control",
  "prefix state stage", "prefix state", "prefix artifact stage", "prefix artifact", "prefix installation stage", "prefix installation", "prefix configuring stage"];

export function seedMovePrefix(target: string, point: string) {
  const intent = readFixedLayoutIntent(target);
  assert.ok(intent && intent.phase === "moving");
  const root = join(target, ".tracker"), source = join(intent.sourceWorkspace, ".tracker"), original = join(source, "data");
  const journal = (phase: string) => join(root, ".fixed-layout-" + intent.operationId + "-" + phase + ".stage");
  if (point === "prefix moving stage") return renameSync(join(root, "fixed-layout.json"), journal("moving"));
  renameSync(original, join(root, "data"));
  if (point === "prefix data") return;
  mkdirSync(original, { mode: 0o700 });
  if (point === "prefix directory") return;
  writeFileSync(join(original, ".runtime-source-fence.json"), fixedLayoutSourceFence(intent), { mode: 0o600 });
  if (point === "prefix fence") return;
  renameSync(join(source, "control"), join(root, "control"));
  if (point === "prefix control") return;
  for (const binding of fixedLayoutBindingEntries(intent)) {
    if (binding.before === binding.after) continue;
    const destination = join(root, binding.tree, binding.path);
    const stage = join(dirname(destination), ".fixed-layout-" + intent.operationId + ".stage");
    writeFileSync(stage, binding.content, { mode: 0o600 });
    if (point === "prefix " + binding.role + " stage") return;
    renameSync(stage, destination);
    if (point === "prefix " + binding.role) return;
  }
  assert.equal(point, "prefix configuring stage");
  writeFileSync(journal("configuring"), JSON.stringify({ ...intent, phase: "configuring" }) + "\n", { mode: 0o600 });
}

export function seedBystander(target: string, point: string) {
  const root = join(target, ".tracker"), control = join(root, "control");
  let lock = ".installation-mutation.lock";
  if (point === "complete new peer") {
    const path = join(root, "data", "machine", "profiles.json"), witness = join(control, "profile-registry.json");
    const before = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    const first = before.profiles[0], profileId = randomUUID();
    assert.ok(first);
    const registration = { ...first.registration, operationId: randomUUID(), writeId: randomUUID(), commandId: randomUUID() };
    const next = advanceProfileRegistryDocument(before, { profiles: [...before.profiles, { ...first, profileId, registration }] });
    const prior = z.looseObject({ revision: z.number(), digest: z.string() }).parse(JSON.parse(readFileSync(witness, "utf8")));
    writeFileSync(path, JSON.stringify(next) + "\n");
    writeFileSync(witness, JSON.stringify({ ...prior, revision: next.revision,
      digest: createHash("sha256").update(canonicalJsonStringify(next)).digest("hex") }) + "\n");
    lock = "stopped-store-" + profileId + ".lock";
  }
  writeFileSync(join(control, lock), JSON.stringify({ nonce: randomUUID() }), { mode: 0o600 });
}

export const deletionCases = ["operation", "session", "registry", "document"].flatMap(step => ["erase " + step, "erase " + step + " conflict"]);

function stopDeletion(point: string, target: string, machine: ReturnType<typeof acquireEntrypointAdmission>) {
  const control = join(target, ".tracker", "control"), publication = join(control, "profile-publication.json");
  const before = machine.readProfileRegistry(), profileId = before.activeProfileId;
  assert.ok(profileId);
  const layout = readFixedLayoutIntent(target);
  const database = layout?.data.find(entry => entry.path === "profiles/" + profileId + "/state.db");
  const plan = layout?.profiles.find(entry => entry.profileId === profileId);
  assert.ok(database && plan);
  const attempt = machine.machine.prepareProfileAccountDeletion(profileId, before.sessionGeneration, "not-needed");
  const operation = LogoutOperationSchema.parse({ schemaVersion: 3, kind: "logout", operationId: attempt.operationId, profileId,
    sessionGeneration: before.sessionGeneration, at: plan.snapshot.capturedAt, phase: "admitted",
    source: { database: { device: database.device, inode: database.inode } } });
  const revoked = advanceProfileRegistryDocument(before, { activeProfileId: null, sessionGeneration: before.sessionGeneration + 1 });
  const document = point.startsWith("erase document"), path = join(machine.stateRoot, "machine", "profiles.json");
  try {
    if (!document && !point.startsWith("erase operation")) machine.machine.publishProfileOperation(operation);
    if (document || point.startsWith("erase registry")) machine.machine.publishProfileRegistry(before, revoked, "profile-logout-requested");
    const replace = privatePath.replacePrivateFile;
    let interrupted = false;
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, destination) => {
      replace(source, destination);
      if (destination !== (document ? path : publication)) return;
      interrupted = true;
      throw new Error("interrupt deletion");
    });
    try {
      assert.throws(() => {
        if (document) machine.machine.deleteProfileAccount(profileId, revoked.sessionGeneration, attempt);
        else if (point.startsWith("erase operation")) machine.machine.publishProfileOperation(operation);
        else if (point.startsWith("erase session")) machine.machine.publishProfileRegistry(before, revoked, "profile-logout-requested");
        else machine.machine.publishProfileRegistry(revoked, advanceProfileRegistryDocument(revoked, {
          profiles: revoked.profiles.map(row => row.profileId === profileId ? { ...row, lifecycle: "cancelling" } : row),
        }));
      });
    } finally { stop.mockRestore(); }
    assert.ok(interrupted);
    return { control, publication, profileId, document, path, before };
  } finally { attempt.release(); }
}

async function checkDeletion(point: string, target: string, run: Restart) {
  const machine = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  const prefix = (() => {
    try { return stopDeletion(point, target, machine); }
    finally { machine.release(); }
  })();
  const { control, publication, profileId, document, path, before } = prefix;
  const journal = join(control, "account-deletion.json"), root = join(target, ".tracker", "data", "profiles", profileId);
  assert.ok(existsSync(journal));
  assert.equal(existsSync(publication), !document);
  assert.equal(existsSync(root), !document);
  assert.equal(ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(path, "utf8"))).profiles.some(row => row.profileId === profileId), !document);
  const conflict = point.endsWith(" conflict");
  if (conflict) {
    const file = document ? join(control, "profile-registry.json") : publication;
    const record: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (document) {
      const witness = z.looseObject({ digest: z.string() }).parse(record);
      writeFileSync(file, JSON.stringify({ ...witness, digest: createHash("sha256").update(canonicalJsonStringify(before)).digest("hex") }) + "\n");
    } else {
      const intent = z.looseObject({ prior: z.looseObject({ revision: z.number() }) }).parse(record);
      writeFileSync(file, JSON.stringify({ ...intent, prior: { ...intent.prior, revision: intent.prior.revision + 1 } }) + "\n");
    }
  }
  await restartUnchanged(run, conflict);
  if (conflict) return;
  await initializeRegisteredPersonStores(target, run.lifetime(), { primaryDisplay: null });
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(publication), false);
  assert.equal(existsSync(root), false);
  await run.renew();
  await run.start();
  const resumed = acquireEntrypointAdmission(target, "exclusive", run.lifetime());
  try {
    assert.deepEqual(resumed.readProfileRegistry().profiles, before.profiles.filter(row => row.profileId !== profileId));
    assert.deepEqual(resumed.machine.readProfileOperations(), []);
  } finally { resumed.release(); }
}

export async function checkSettledWitnessLock(target: string, run: Restart) {
  const layout = readFixedLayoutIntent(target);
  const plan = layout?.profiles[0];
  assert.ok(layout && plan);
  const files = legacyLayoutFiles(target, plan.profileId, DatabaseSync);
  const store = { ...files, binding: { installationId: layout.installationId, profileId: plan.profileId } };
  const settled = requireStoreWitness(store, files.path);
  writeFileSync(files.lock, JSON.stringify({ nonce: randomUUID() }), { mode: 0o600 });
  const before = run.evidence();
  await run.renew();
  await run.start();
  assert.deepEqual(run.evidence(), before);
  await initializeRegisteredPersonStores(target, run.lifetime(), { primaryDisplay: null });
  assert.equal(existsSync(files.lock), false);
  assert.deepEqual(requireStoreWitness(store, files.path), settled);
}
