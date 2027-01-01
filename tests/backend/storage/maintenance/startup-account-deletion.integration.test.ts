import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import nativeFs, { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { initializeDashboard } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { DashboardShutdownCompletedWithErrors } from "../../../../src/backend/app/composition/runtime-composition.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { ChatGptCredentialRecordSchema, createChatGptCredentialRepository } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { fileStatus, sameDirectory } from "../../../../src/backend/storage/file-identity.js";
import { AccountDeletionIntentSchema, readAccountDeletionNotice } from "../../../../src/backend/storage/maintenance/interrupted-account-deletion.js";
import { readPendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { authorityContentFingerprint } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { AuthorityBackupRequestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { LogoutOperationSchema, ProfileRegistryDocumentSchema } from "../../../../src/models/profiles/profile.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { composeDashboardApplication, publicProfileShellFixture } from "../../../support/helpers/backend/public-profile-shell.js";
import { credentialKeychainTestEnvironment, FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { scaledMs } from "../../../support/time-scale.js";
import { failingStart } from "./startup-account-deletion.logout-child.js";

const planning = vi.hoisted(() => ({ failure: undefined as Error | undefined, once: false, attempts: 0 }));
const recording = vi.hoisted(() => ({ failure: undefined as Error | undefined }));
vi.mock("../../../../src/backend/storage/maintenance/process-closure.js", async load => ({
  ...await load<typeof import("../../../../src/backend/storage/maintenance/process-closure.js")>(),
  assertProfileCensusSupported() {},
  proveProfileRootsUnused() {
    planning.attempts += 1;
    const { failure } = planning;
    if (planning.once) planning.failure = undefined;
    if (failure !== undefined) throw failure;
  },
}));
vi.mock("../../../../src/backend/storage/maintenance/interrupted-account-deletion.js", async load => {
  const actual = await load<typeof import("../../../../src/backend/storage/maintenance/interrupted-account-deletion.js")>();
  return { ...actual, accountDeletionRecorded(workspace: string) {
    if (recording.failure !== undefined) throw recording.failure;
    return actual.accountDeletionRecorded(workspace);
  } };
});
beforeEach(() => {
  recording.failure = undefined;
  Object.assign(planning, { failure: undefined, once: false, attempts: 0 });
});

const diskFull = () => Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
const databaseFull = () => Object.assign(new Error("synthetic full database"), { code: "ERR_SQLITE_ERROR", errcode: 13 });

type Initialize = (...input: Parameters<typeof initializeRegisteredPersonStores>) => Promise<unknown>;

async function deletionFixture() {
  const initial = await publicProfileShellFixture(), { root } = initial;
  let lifetime: RuntimeLifetimeLock | undefined = initial.lifetime;
  let machine: typeof initial.machine | undefined = initial.machine;
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const stop = async () => {
    const running = app;
    app = undefined;
    await running?.stop();
    machine?.release();
    machine = undefined;
    await lifetime?.close();
    lifetime = undefined;
  };
  onTestFinished(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const control = join(root, ".tracker", "control");
  return {
    root, stop, control, journal: join(control, "account-deletion.json"),
    get machine() {
      assert.ok(machine);
      return machine;
    },
    async open() {
      assert.ok(machine && lifetime);
      app = await composeDashboardApplication({ lifetimeLock: lifetime, admission: machine, isolation: rebuildRuntimeIsolation,
        repoRoot: root, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
        shutdownBackup: async () => {} });
      return `http://127.0.0.1:${app.port}`;
    },
    async restart(initialize: Initialize = initializeRegisteredPersonStores) {
      await stop();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      await initialize(root, lifetime, { primaryDisplay: null });
      machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
    },
  };
}
type Fixture = Awaited<ReturnType<typeof deletionFixture>>;

async function openWorkspace(base: string) {
  const response = await fetch(`${base}/api/v1/profile/state`), active = PublicProfileStateSchema.parse(await response.json());
  const credential = response.headers.get("x-relay-session");
  assert.ok(active.state === "active" && credential);
  return { active, credential };
}

function send(base: string, credential: string, path: string, body: unknown) {
  return fetch(`${base}/api/v1/profile/${path}`, { method: "POST",
    headers: { origin: base, "content-type": "application/json", "x-relay-session": credential }, body: JSON.stringify(body) });
}

function erase(base: string, { active, credential }: Awaited<ReturnType<typeof openWorkspace>>) {
  return send(base, credential, "delete-account", { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
}

async function stoppingAfterRename(path: string, occurrence: number, work: () => Promise<void>) {
  const rename = nativeFs.renameSync;
  let seen = 0;
  const spy = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, target) => {
    rename(source, target);
    if (String(target) === path && ++seen === occurrence) throw new Error("synthetic stop");
  });
  syncBuiltinESMExports();
  try { await work(); }
  finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
  assert.ok(seen >= occurrence);
}

async function stopDeletion(f: Fixture, phase: "intent" | "plan") {
  const base = await f.open(), original = await openWorkspace(base);
  await stoppingAfterRename(f.journal, phase === "intent" ? 1 : 2, async () => {
    assert.notEqual((await erase(base, original)).status, 200);
  });
  assert.ok(existsSync(f.journal));
  if (phase === "plan") await assert.rejects(f.stop(), DashboardShutdownCompletedWithErrors);
  return original.active;
}

function assertWithdrawn(f: Fixture, profileId: string) {
  assert.equal(existsSync(f.journal), false);
  assert.ok(f.machine.readProfileRegistry().profiles.some(row => row.profileId === profileId && row.lifecycle === "ready"));
  assert.deepEqual(f.machine.machine.readProfileOperations(), []);
}

it.each(["intent", "plan"] as const)("finishes a confirmed deletion that stopped after its %s", async phase => {
  const f = await deletionFixture(), active = await stopDeletion(f, phase);
  for (let start = 0; start < 2; start += 1) {
    await f.restart();
    assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
    assert.equal(existsSync(f.journal), false);
    assert.equal(existsSync(join(f.machine.stateRoot, "profiles", active.profileId)), false);
    assert.equal(readAccountDeletionNotice(f.control), undefined);
  }
  assert.notEqual((await openWorkspace(await f.open())).active.profileId, active.profileId);
});

it("answers with the original refusal and an unknown request when the check for a recorded deletion fails", async () => {
  const f = await deletionFixture(), base = await f.open(), original = await openWorkspace(base);
  recording.failure = new Error("synthetic unreadable control folder");
  await stoppingAfterRename(f.journal, 1, async () => {
    const response = await erase(base, original);
    assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED", deletionRecorded: "unknown" });
  });
  assert.ok(existsSync(f.journal));
});

it("does not say that the account was kept when the last flush of a finished erasure fails", async () => {
  const f = await deletionFixture(), base = await f.open(), original = await openWorkspace(base);
  const { fsyncSync, unlinkSync } = nativeFs;
  let erased = false, failures = 0;
  const unlink = vi.spyOn(nativeFs, "unlinkSync").mockImplementation(path => {
    unlinkSync(path);
    if (String(path) === f.journal) erased = true;
  });
  const flush = vi.spyOn(nativeFs, "fsyncSync").mockImplementation(descriptor => {
    if (erased && ++failures === 1) throw Object.assign(new Error("synthetic flush failure"), { code: "EIO" });
    fsyncSync(descriptor);
  });
  syncBuiltinESMExports();
  try {
    const response = await erase(base, original);
    assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED", deletionRecorded: "unknown" });
  } finally {
    unlink.mockRestore();
    flush.mockRestore();
    syncBuiltinESMExports();
  }
  assert.ok(failures > 0);
  assert.equal(existsSync(f.journal), false);
  await f.restart();
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it("finishes at restart after planning failed once", async () => {
  const f = await deletionFixture(), base = await f.open(), original = await openWorkspace(base);
  planning.failure = diskFull();
  assert.notEqual((await erase(base, original)).status, 200);
  planning.failure = undefined;
  await f.restart();
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(f.journal), false);
});

it.each([
  { source: "disk", failure: diskFull },
  { source: "database", failure: databaseFull },
])("opens the workspace with a lasting notice when planning keeps failing on a full $source", async ({ failure }) => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent"), keys = FakeKeyringEntry.snapshot();
  planning.failure = failure();
  planning.attempts = 0;
  await f.restart();
  assert.equal(planning.attempts, 1);
  assertWithdrawn(f, active.profileId);
  assert.deepEqual(FakeKeyringEntry.snapshot(), keys);
  const notice = readAccountDeletionNotice(f.control);
  assert.deepEqual([notice?.reason, notice?.assistant], ["storage-full", "not-needed"]);
  planning.failure = undefined;
  await f.restart();
  assertWithdrawn(f, active.profileId);
  const base = await f.open(), opened = await openWorkspace(base);
  assert.equal(opened.active.profileId, active.profileId);
  assert.deepEqual(opened.active.deletionNotice, { noticeId: notice?.operationId, reason: "storage-full", assistant: "not-needed" });
  const dismissed = await send(base, opened.credential, "account/deletion-notice/dismiss", { noticeId: notice?.operationId });
  assert.equal(dismissed.status, 200);
  assert.equal((await openWorkspace(base)).active.deletionNotice, undefined);
  const again = await erase(base, await openWorkspace(base));
  assert.deepEqual(await again.json(), { state: "signed-out", signUpRequired: true });
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

async function restartAfterKilledStop(f: Fixture, profileId: string) {
  await f.stop();
  assert.deepEqual(readPendingShutdownBackup(f.root), new Set([profileId]));
  const backup = vi.spyOn(AuthorityBackupService.prototype, "request");
  onTestFinished(() => { backup.mockRestore(); });
  await f.restart((root, lifetime, facts) => initializeDashboard(root, () => lifetime, () => Promise.resolve(facts)));
  assert.equal(readPendingShutdownBackup(f.root), undefined);
  return backup.mock.calls.map(([request]) => AuthorityBackupRequestSchema.parse(request).trigger);
}

it("finishes a requested deletion after a killed stop without a backup of the deleted person", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  assert.deepEqual(await restartAfterKilledStop(f, active.profileId), []);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(f.journal), false);
  assert.equal(existsSync(join(f.machine.stateRoot, "profiles", active.profileId)), false);
});

it("makes up the backup after a killed stop when the requested deletion is withdrawn", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  Object.assign(planning, { failure: diskFull(), once: true });
  assert.deepEqual(await restartAfterKilledStop(f, active.profileId), ["graceful-drain"]);
  assertWithdrawn(f, active.profileId);
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "storage-full");
});

it("finishes an interrupted withdrawal and never returns to the deletion", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  planning.failure = diskFull();
  await stoppingAfterRename(join(f.control, "account-deletion-notice.json"), 1, async () => {
    await assert.rejects(f.restart(), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
  });
  assert.ok(existsSync(f.journal));
  Object.assign(planning, { failure: undefined, attempts: 0 });
  await f.restart();
  assert.equal(planning.attempts, 0);
  assertWithdrawn(f, active.profileId);
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "storage-full");
});

it("stays closed when a withdrawal cannot prove the credentials are intact", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  rmSync(join(f.machine.stateRoot, "machine", "duo-credentials", `${active.profileId}.json`));
  for (let start = 0; start < 2; start += 1) await assert.rejects(f.restart());
  assert.ok(existsSync(f.journal));
  assert.equal(readAccountDeletionNotice(f.control), undefined);
});

it.each(["local", "unconfirmed", "confirmed"] as const)("reports a %s Assistant disconnect and forgets its local sign-in", async assistant => {
  const f = await deletionFixture(), { active } = await openWorkspace(await f.open());
  await f.restart();
  const admission = f.machine.profiles.admitProfile(active.profileId);
  const repository = createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot });
  await repository.withLock(async transaction => {
    transaction.replace(ChatGptCredentialRecordSchema.parse({ schemaVersion: 1, revision: 1, hostId: "urn:uuid:00000000-0000-4000-8000-000000000001",
      clientId: "oaiapp_synthetic", registration: { subject: "synthetic", name: "Synthetic", email: "synthetic@example.test" }, session: null }), null);
  });
  admission.release();
  const attempt = f.machine.machine.prepareProfileAccountDeletion(active.profileId, f.machine.readProfileRegistry().sessionGeneration, assistant === "local" ? "local" : "unconfirmed");
  if (assistant === "confirmed") attempt.recordAssistant(assistant);
  attempt.release();
  planning.failure = diskFull();
  await f.restart();
  assertWithdrawn(f, active.profileId);
  assert.equal(readAccountDeletionNotice(f.control)?.assistant, assistant);
  await openWorkspace(await f.open());
  await f.restart();
  const restored = f.machine.profiles.admitProfile(active.profileId);
  try {
    const record = createChatGptCredentialRepository({ admission: restored, stateRoot: restored.stateRoot }).read();
    assert.deepEqual([record?.clientId, record?.registration, record?.session], [null, null, null]);
  } finally { restored.release(); }
});

async function cuttingOff(path: string, occurrence: number, work: () => Promise<void>, crowded?: string) {
  const write = nativeFs.writeFileSync;
  let seen = 0;
  const spy = vi.spyOn(nativeFs, "writeFileSync").mockImplementation((target, data, options) => {
    if (String(target) === crowded && existsSync(path)) throw diskFull();
    if (String(target) !== path || ++seen !== occurrence) {
      write(target, data, options);
      return;
    }
    assert.ok(data instanceof Uint8Array);
    write(target, data.subarray(0, Math.floor(data.length / 2)), options);
    throw diskFull();
  });
  syncBuiltinESMExports();
  try { await work(); }
  finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
  assert.ok(seen >= occurrence);
}

it("opens with the notice when the disk is full while the plan is written", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent"), stage = `${f.journal}.publication.stage`;
  await cuttingOff(stage, 1, () => f.restart(), join(f.control, "account-deletion-notice.json.stage"));
  assertWithdrawn(f, active.profileId);
  assert.equal(existsSync(stage), false);
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "storage-full");
  assert.equal((await openWorkspace(await f.open())).active.profileId, active.profileId);
});

it("refuses a stage beside the request that the deletion did not write", async () => {
  const f = await deletionFixture();
  await stopDeletion(f, "intent");
  const stage = `${f.journal}.publication.stage`, bytes = Buffer.from('{"synthetic":');
  writeFileSync(stage, bytes, { mode: 0o600 });
  for (let start = 0; start < 2; start += 1) await assert.rejects(f.restart(), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
  assert.deepEqual(readFileSync(stage), bytes);
  assert.ok(existsSync(f.journal));
});

it.each([
  { file: "account-deletion.json", occurrence: 1 },
  { file: "account-deletion.json", occurrence: 2 },
  { file: "browser-roots.json", occurrence: 1 },
])("finishes the erasure after progress write $occurrence of $file was cut off", async ({ file, occurrence }) => {
  const f = await deletionFixture(), machine = join(f.machine.stateRoot, "machine");
  await stopDeletion(f, "plan");
  const stage = `${join(file === "account-deletion.json" ? f.control : machine, file)}.account-deletion.tmp`;
  await cuttingOff(stage, occurrence, async () => { await assert.rejects(f.restart()); });
  assert.ok(existsSync(stage));
  await f.restart();
  assert.deepEqual([stage, f.journal].map(path => existsSync(path)), [false, false]);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

it("refuses erasure progress that the deletion did not write", async () => {
  const f = await deletionFixture();
  await stopDeletion(f, "plan");
  const stage = `${f.journal}.account-deletion.tmp`, bytes = Buffer.from('{"synthetic":');
  writeFileSync(stage, bytes, { mode: 0o600 });
  for (let start = 0; start < 2; start += 1) await assert.rejects(f.restart(), { code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
  assert.deepEqual(readFileSync(stage), bytes);
  assert.ok(existsSync(f.journal));
});

type Publication = "logout request" | "sign-out" | "restored person" | "removed logout";

function publicationOf(f: Fixture, text: string): Publication {
  if (text.includes('"operation":{"kind":"write"')) return "logout request";
  if (text.includes('"operation":{"kind":"delete"')) return "removed logout";
  return existsSync(join(f.control, "account-deletion-notice.json")) ? "restored person" : "sign-out";
}

async function stopAtPublication(f: Fixture, publication: Publication) {
  const path = join(f.control, "profile-publication.json"), rename = nativeFs.renameSync;
  let stopped = false;
  const spy = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, target) => {
    if (stopped) throw new Error("synthetic stop");
    rename(source, target);
    if (String(target) !== path || publicationOf(f, readFileSync(path, "utf8")) !== publication) return;
    stopped = true;
    throw new Error("synthetic stop");
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.restart()); }
  finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
  assert.ok(stopped && existsSync(path));
  return path;
}

it.each(["logout request", "sign-out"] as const)("finishes the deletion after a stop between the %s publication and its file", async publication => {
  const f = await deletionFixture();
  await stopDeletion(f, "intent");
  const path = await stopAtPublication(f, publication);
  await f.restart();
  assert.deepEqual([path, f.journal].map(file => existsSync(file)), [false, false]);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
});

type LogoutFault = "unproved" | "idle" | "rollback" | "intent" | "before" | "after" | "changed-after" | "ready";
type LogoutPhase = "prepared" | "commit-intent" | "done";
function logoutRecord(f: Fixture) {
  const { operationId } = AccountDeletionIntentSchema.parse(JSON.parse(readFileSync(f.journal, "utf8")));
  return join(f.machine.stateRoot, "machine", "operations", `${operationId}.json`);
}

async function startWithFailingLogout(f: Fixture, record: string, phase: LogoutPhase, { fault = "before", start = 1 }: { fault?: LogoutFault; start?: number } = {}) {
  await f.stop();
  let result: unknown;
  const { stop } = await startOwnedChild({ command: process.execPath, readyMs: scaledMs(20_000), stopMs: scaledMs(5_000),
    args: ["--import", testProcessImport(), "--input-type=module", "-e", failingStart, f.root, record, phase, phase === "prepared" ? "BEGIN IMMEDIATE" : "COMMIT", fault],
    env: credentialKeychainTestEnvironment(process.env), async ready(child, signal) {
      result = (await once(createInterface({ input: child.stdout }), "line", { signal }))[0];
    } });
  await stop();
  assert.ok(typeof result === "string");
  const count = z.number().int().nonnegative();
  const report = z.strictObject({ result: z.string(), hits: count, commits: count, rollbacks: count }).parse(JSON.parse(result));
  if (fault === "intent" || fault === "idle") {
    assert.equal(report.hits, start === 1 ? 1 : 0);
    assert.equal(report.rollbacks, start === 1 ? 1 : 0);
  } else if (phase !== "prepared") assert.equal(report.hits, fault === "rollback" && start > 1 ? 0 : 1);
  const committed = ["after", "changed-after"].includes(fault) || (fault === "ready" && start === 1);
  assert.equal(report.commits, committed ? 1 : 0);
  return report.result;
}
async function refuseAtLogout(f: Fixture, phase: LogoutPhase, fault: LogoutFault = "before") {
  const record = logoutRecord(f);
  assert.equal(await startWithFailingLogout(f, record, phase, { fault }), "PROFILE_ACCOUNT_DELETION_REFUSED");
  assert.equal(LogoutOperationSchema.parse(JSON.parse(readFileSync(record, "utf8"))).settlement?.phase, phase);
  assert.ok(existsSync(f.journal));
  return record;
}

it("opens the workspace at the second start while the logout keeps failing", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent"), record = await refuseAtLogout(f, "prepared");
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "storage-full");
  for (let start = 2; start <= 3; start += 1) {
    assert.equal(await startWithFailingLogout(f, record, "prepared"), "opened");
    assert.equal(existsSync(f.journal), false);
  }
  await f.restart();
  assertWithdrawn(f, active.profileId);
  const { active: opened } = await openWorkspace(await f.open());
  assert.deepEqual([opened.profileId, opened.deletionNotice?.reason], [active.profileId, "storage-full"]);
});

it("opens on the next two starts when the stopped database proves the logout commit failed", () => checkLogoutRollback("rollback"));
it("opens on the next two starts after SQLite rolls back the original idle logout", () => checkLogoutRollback("idle"));

async function checkLogoutRollback(fault: "idle" | "rollback") {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  const record = await refuseAtLogout(f, "commit-intent", fault);
  const { settlement } = LogoutOperationSchema.parse(JSON.parse(readFileSync(record, "utf8")));
  assert.ok(settlement?.after && (settlement.before === settlement.after) === (fault === "idle"));
  assert.equal(readAccountDeletionNotice(f.control)?.reason, fault === "idle" ? "storage-full" : undefined);
  for (const start of [2, 3]) assert.equal(await startWithFailingLogout(f, record, "commit-intent", { fault, start }), "opened");
  await f.restart();
  assertWithdrawn(f, active.profileId);
  assert.equal((await openWorkspace(await f.open())).active.profileId, active.profileId);
});
it("withdraws after native rollback when logout commit intent cannot be published", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  const intent = AccountDeletionIntentSchema.parse(JSON.parse(readFileSync(f.journal, "utf8")));
  const record = await refuseAtLogout(f, "prepared", "intent");
  const logout = LogoutOperationSchema.parse(JSON.parse(readFileSync(record, "utf8")));
  assert.deepEqual([logout.operationId, logout.profileId, logout.sessionGeneration], [intent.operationId, active.profileId, active.epoch]);
  const publication = join(f.control, "profile-publication.json");
  assert.equal(existsSync(publication), false);
  const notice = readAccountDeletionNotice(f.control);
  assert.ok(notice);
  assert.deepEqual([notice.operationId, notice.installationId, notice.profileId, notice.reason],
    [intent.operationId, intent.installationId, active.profileId, "storage-full"]);
  for (let start = 2; start <= 3; start += 1) {
    assert.equal(await startWithFailingLogout(f, record, "prepared", { fault: "intent", start }), "opened");
    assert.deepEqual([record, publication, f.journal].map(path => existsSync(path)), [false, false, false]);
    assert.deepEqual(readAccountDeletionNotice(f.control), notice);
  }
  await f.restart();
  assertWithdrawn(f, active.profileId);
  const { active: opened } = await openWorkspace(await f.open());
  assert.deepEqual([opened.profileId, opened.deletionNotice?.noticeId, opened.deletionNotice?.reason], [active.profileId, intent.operationId, "storage-full"]);
});

it("records no withdrawal when the logout may have been saved", () => checkLogoutRefusal("unproved"));

it.each(["after", "changed-after"] as const)("records no withdrawal when the logout commit acknowledgement is lost (%s)", checkLogoutRefusal);

it("refuses deletion without recommitting when ready publication fails after durable logout", () => checkLogoutRefusal("ready"));

async function checkLogoutRefusal(fault: LogoutFault) {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  const deletionText = readFileSync(f.journal, "utf8");
  const intent = AccountDeletionIntentSchema.parse(JSON.parse(deletionText));
  assert.deepEqual([intent.profileId, intent.confirmedEpoch], [active.profileId, active.epoch]);
  const root = f.machine.stateRoot, path = join(root, "profiles", active.profileId, "state.db");
  const registryPath = join(root, "machine", "profiles.json");
  const original = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registryPath, "utf8")));
  assert.deepEqual([original.installationId, original.activeProfileId, original.sessionGeneration], [intent.installationId, active.profileId, active.epoch]);
  const account = original.profiles.find(row => row.profileId === active.profileId);
  assert.ok(account);
  const { dev, ino } = fileStatus(path);
  const phase = fault === "ready" ? "done" : "commit-intent";
  const record = await refuseAtLogout(f, phase, fault);
  const logoutText = readFileSync(record, "utf8"), registryText = readFileSync(registryPath, "utf8");
  const first = LogoutOperationSchema.parse(JSON.parse(logoutText));
  assert.deepEqual([first.operationId, first.profileId, first.sessionGeneration], [intent.operationId, active.profileId, active.epoch]);
  assert.ok(sameDirectory(first.source.database, { device: dev, inode: ino }));
  for (let start = 1; start <= 3; start += 1) {
    if (start > 1) assert.equal(await startWithFailingLogout(f, record, phase, { fault: fault === "unproved" ? "before" : fault, start }), "PROFILE_ACCOUNT_DELETION_REFUSED");
    const deletion = readFileSync(f.journal, "utf8");
    assert.equal(deletion, deletionText);
    assert.deepEqual(AccountDeletionIntentSchema.parse(JSON.parse(deletion)), intent);
    assert.equal(existsSync(join(f.control, "profile-publication.json")), false);
    assert.equal(readFileSync(registryPath, "utf8"), registryText);
    const registry = ProfileRegistryDocumentSchema.parse(JSON.parse(registryText));
    assert.deepEqual([registry.installationId, registry.activeProfileId, registry.sessionGeneration], [intent.installationId, null, active.epoch + 1]);
    assert.deepEqual(registry.profiles.find(row => row.profileId === active.profileId), { ...account, lifecycle: "cancelling" });
    const current = readFileSync(record, "utf8");
    assert.equal(current, logoutText);
    const logout = LogoutOperationSchema.parse(JSON.parse(current));
    assert.deepEqual(logout, first);
    assert.ok(logout.settlement?.phase === phase);
    if (fault === "changed-after") assert.notEqual(logout.settlement.before, logout.settlement.after);
    else assert.equal(logout.settlement.before, logout.settlement.after);
    const source = fileStatus(path);
    assert.ok(sameDirectory(logout.source.database, { device: source.dev, inode: source.ino }));
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(authorityContentFingerprint(database), logout.settlement.after);
    } finally { database.close(); }
    assert.equal(readAccountDeletionNotice(f.control), undefined);
  }
  await f.restart();
  assert.equal(existsSync(record), false);
  assert.equal(existsSync(join(f.control, "profile-publication.json")), false);
  assert.equal(existsSync(join(root, "profiles", active.profileId)), false);
  assert.equal(existsSync(path), false);
  assert.equal(readAccountDeletionNotice(f.control), undefined);
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(f.journal), false);
}

it.each(["restored person", "removed logout"] as const)("finishes the withdrawal after a stop between the %s publication and its file", async publication => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent");
  await refuseAtLogout(f, "prepared");
  const path = await stopAtPublication(f, publication);
  await f.restart();
  assert.equal(existsSync(path), false);
  assertWithdrawn(f, active.profileId);
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "storage-full");
});

it.each([
  ["logout request", "another operation", (text: string) => text.replaceAll(/"operationId":"[^"]+"/gu, `"operationId":"${randomUUID()}"`)],
  ["sign-out", "another change of the person", (text: string) => text.replace(/"duoState":"[^"]+"/u,
    value => value.includes("not-set-up") ? '"duoState":"ready"' : '"duoState":"not-set-up"')],
] as const)("refuses an unapplied %s publication that holds %s", async (publication, _change, alter) => {
  const f = await deletionFixture();
  await stopDeletion(f, "intent");
  const path = await stopAtPublication(f, publication), text = readFileSync(path, "utf8"), altered = alter(text);
  assert.notEqual(altered, text);
  writeFileSync(path, altered);
  for (let start = 0; start < 2; start += 1) await assert.rejects(f.restart());
  assert.equal(readFileSync(path, "utf8"), altered);
  assert.ok(existsSync(f.journal));
});

it("withdraws with the unfinished work as the reason and keeps that work", async () => {
  const f = await deletionFixture(), { active } = await openWorkspace(await f.open()), operationId = randomUUID();
  await f.restart();
  const { sessionGeneration, profiles } = f.machine.readProfileRegistry();
  assert.equal(profiles.find(row => row.profileId === active.profileId)?.duoState, "not-set-up");
  f.machine.machine.publishProfileOperation({ schemaVersion: 1, kind: "duo-reenrol", operationId, profileId: active.profileId,
    first: { operationId, epoch: sessionGeneration, protectedRevision: 1 }, createdAt: IsoInstantSchema.parse("2026-11-05T12:00:00.000Z"),
    draft: { accountId: randomUUID(), generation: 1, attempts: [] } });
  f.machine.machine.prepareProfileAccountDeletion(active.profileId, sessionGeneration, "not-needed").release();
  await f.restart();
  assert.equal(existsSync(f.journal), false);
  assert.ok(f.machine.readProfileRegistry().profiles.some(row => row.profileId === active.profileId && row.lifecycle === "ready"));
  assert.deepEqual(f.machine.machine.readProfileOperations().map(row => row.operationId), [operationId]);
  assert.equal(readAccountDeletionNotice(f.control)?.reason, "work-unfinished");
});
