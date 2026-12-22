import assert from "node:assert/strict";
import nativeFs, { existsSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { beforeEach, it, onTestFinished, vi } from "vitest";
import { initializeDashboard } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { DashboardShutdownCompletedWithErrors } from "../../../../src/backend/app/composition/runtime-composition.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { ChatGptCredentialRecordSchema, createChatGptCredentialRepository } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { readAccountDeletionNotice } from "../../../../src/backend/storage/maintenance/interrupted-account-deletion.js";
import { readPendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { composeDashboardApplication, publicProfileShellFixture } from "../../../support/helpers/backend/public-profile-shell.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";

const planning = vi.hoisted(() => ({ failure: undefined as Error | undefined, once: false, attempts: 0 }));
vi.mock("../../../../src/backend/storage/maintenance/process-closure.js", async load => ({
  ...await load<typeof import("../../../../src/backend/storage/maintenance/process-closure.js")>(),
  proveProfileRootsUnused() {
    planning.attempts += 1;
    const { failure } = planning;
    if (planning.once) planning.failure = undefined;
    if (failure !== undefined) throw failure;
  },
}));
beforeEach(() => { Object.assign(planning, { failure: undefined, once: false, attempts: 0 }); });

const diskFull = () => Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });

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

it("finishes at restart after planning failed once", async () => {
  const f = await deletionFixture(), base = await f.open(), original = await openWorkspace(base);
  planning.failure = diskFull();
  assert.notEqual((await erase(base, original)).status, 200);
  planning.failure = undefined;
  await f.restart();
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(f.journal), false);
});

it("opens the workspace with a lasting notice when planning keeps failing", async () => {
  const f = await deletionFixture(), active = await stopDeletion(f, "intent"), keys = FakeKeyringEntry.snapshot();
  planning.failure = diskFull();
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
  return backup.mock.calls.map(([request]) => request.trigger);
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

it.each(["unconfirmed", "confirmed"] as const)("reports a %s Assistant disconnect and forgets its local sign-in", async assistant => {
  const f = await deletionFixture(), { active } = await openWorkspace(await f.open());
  await f.restart();
  const admission = f.machine.profiles.admitProfile(active.profileId);
  const repository = createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot });
  await repository.withLock(async transaction => {
    transaction.replace(ChatGptCredentialRecordSchema.parse({ schemaVersion: 1, revision: 1, hostId: "urn:uuid:00000000-0000-4000-8000-000000000001",
      clientId: "oaiapp_synthetic", registration: { subject: "synthetic", name: "Synthetic", email: "synthetic@example.test" }, session: null }), null);
  });
  admission.release();
  const attempt = f.machine.machine.prepareProfileAccountDeletion(active.profileId, f.machine.readProfileRegistry().sessionGeneration, "unconfirmed");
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
