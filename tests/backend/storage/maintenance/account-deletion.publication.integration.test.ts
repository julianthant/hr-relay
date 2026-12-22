import assert from "node:assert/strict";
import nativeFs, { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AccountDeletionIntentSchema } from "../../../../src/backend/storage/maintenance/interrupted-account-deletion.js";
import { AccountDeletionRefusedError, AccountDeletionSchema } from "../../../../src/backend/storage/maintenance/account-deletion.js";
import { fixedLayoutEntries } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { composeDashboardApplication, publicProfileShellFixture } from "../../../support/helpers/backend/public-profile-shell.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";

vi.mock("../../../../src/backend/storage/maintenance/process-closure.js", async load => ({
  ...await load<typeof import("../../../../src/backend/storage/maintenance/process-closure.js")>(),
  assertProfileCensusSupported() {},
  proveProfileRootsUnused() {},
}));

async function publicationFixture() {
  const initial = await publicProfileShellFixture();
  const { root } = initial;
  let { lifetime, machine } = initial;
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  const stop = async () => {
    await app?.stop();
    app = undefined;
    machine.release();
    await lifetime.close();
  };
  onTestFinished(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const journal = join(root, ".tracker", "control", "account-deletion.json");
  return {
    journal, stage: journal + ".publication.stage", get machine() { return machine; },
    async open() {
      app = await composeDashboardApplication({ lifetimeLock: lifetime, admission: machine, isolation: rebuildRuntimeIsolation,
        repoRoot: root, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
        shutdownBackup: async () => {} });
      return `http://127.0.0.1:${app.port}`;
    },
    async restart() {
      await stop();
      lifetime = await RuntimeLifetimeLock.acquire(0);
      machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
    },
  };
}

async function openWorkspace(base: string) {
  const response = await fetch(base + "/api/v1/profile/state");
  const active = PublicProfileStateSchema.parse(await response.json());
  const credential = response.headers.get("x-relay-session");
  assert.ok(active.state === "active" && credential);
  return { active, credential, confirmation: { confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch } };
}

function erase(base: string, confirmation: Awaited<ReturnType<typeof openWorkspace>>["confirmation"], credential: string) {
  return fetch(base + "/api/v1/profile/delete-account", { method: "POST",
    headers: { origin: base, "content-type": "application/json", "x-relay-session": credential }, body: JSON.stringify(confirmation) });
}

async function interruptPublicationRename(f: Awaited<ReturnType<typeof publicationFixture>>, base: string,
  original: Awaited<ReturnType<typeof openWorkspace>>, phase: "intent" | "plan") {
  const rename = nativeFs.renameSync;
  const spy = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, target) => {
    if (String(target) === f.journal && existsSync(f.journal) === (phase === "plan")) throw new Error("synthetic stop before erase publication");
    rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    const response = await erase(base, original.confirmation, original.credential);
    assert.deepEqual(await response.json(), { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED", ...(phase === "plan" && { deletionRecorded: true }) });
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

it.each(["abandoned", "partial", "empty", "foreign", "another session", "unexplained"] as const)("handles %s unpublished erase intent bytes at fresh startup", async state => {
  const f = await publicationFixture(), base = await f.open(), original = await openWorkspace(base);
  const before = f.machine.readProfileRegistry(), keys = FakeKeyringEntry.snapshot();
  await interruptPublicationRename(f, base, original, "intent");
  assert.equal(existsSync(f.journal), false);
  assert.deepEqual(f.machine.readProfileRegistry(), before);
  const bytes = readFileSync(f.stage);
  const intent = AccountDeletionIntentSchema.parse(JSON.parse(bytes.toString("utf8")));
  assert.deepEqual([intent.installationId, intent.profileId, intent.confirmedEpoch], [before.installationId, original.active.profileId, original.active.epoch]);
  const written = {
    abandoned: bytes, partial: bytes.subarray(0, bytes.length - 1), empty: Buffer.alloc(0),
    foreign: Buffer.from(canonicalJsonStringify({ ...intent, installationId: "00000000-0000-4000-8000-000000000001" })),
    "another session": Buffer.from(canonicalJsonStringify({ ...intent, confirmedEpoch: intent.confirmedEpoch + 1 })).subarray(0, bytes.length - 1),
    unexplained: Buffer.from("{\"synthetic\":"),
  };
  const altered = written[state];
  writeFileSync(f.stage, altered);
  if (state === "foreign" || state === "another session" || state === "unexplained") {
    await assert.rejects(f.restart(), AccountDeletionRefusedError);
    assert.deepEqual(readFileSync(f.stage), altered);
    assert.equal(existsSync(f.journal), false);
    assert.deepEqual(FakeKeyringEntry.snapshot(), keys);
    return;
  }
  await f.restart();
  assert.equal(existsSync(f.stage), false);
  assert.deepEqual(f.machine.readProfileRegistry(), before);
  assert.deepEqual(FakeKeyringEntry.snapshot(), keys);
  const restarted = await f.open(), current = await openWorkspace(restarted);
  const erased = await erase(restarted, current.confirmation, current.credential);
  assert.equal(erased.status, 200);
  assert.deepEqual(await erased.json(), { state: "signed-out", signUpRequired: true });
  assert.deepEqual([f.journal, f.stage].map(path => existsSync(path)), [false, false]);
});

it("retains a staged plan with a foreign operation beside the unresolved intent", async () => {
  const f = await publicationFixture(), base = await f.open(), original = await openWorkspace(base);
  const keys = FakeKeyringEntry.snapshot();
  await interruptPublicationRename(f, base, original, "plan");
  const journal = readFileSync(f.journal);
  const plan = AccountDeletionSchema.parse(JSON.parse(readFileSync(f.stage, "utf8")));
  const altered = Buffer.from(canonicalJsonStringify({ ...plan, operationId: "00000000-0000-4000-8000-000000000001" }));
  writeFileSync(f.stage, altered);
  await assert.rejects(f.restart(), AccountDeletionRefusedError);
  assert.deepEqual(readFileSync(f.journal), journal);
  assert.deepEqual(readFileSync(f.stage), altered);
  assert.deepEqual(FakeKeyringEntry.snapshot(), keys);
});

it("refuses the lost erase confirmation under both credentials after a new lifetime opens a blank workspace", async () => {
  const f = await publicationFixture(), base = await f.open(), original = await openWorkspace(base);
  const dropped = await erase(base, original.confirmation, original.credential);
  await dropped.body?.cancel();
  assert.deepEqual(f.machine.readProfileRegistry().profiles, []);
  assert.equal(existsSync(join(f.machine.stateRoot, "profiles", original.active.profileId)), false);
  await f.restart();
  const restarted = await f.open(), fresh = await openWorkspace(restarted);
  assert.notEqual(fresh.credential, original.credential);
  assert.notEqual(fresh.active.profileId, original.active.profileId);
  assert.ok(fresh.active.epoch > original.active.epoch && fresh.active.duoState === "not-set-up");
  const snapshot = () => ({
    registry: f.machine.readProfileRegistry(),
    files: ["profiles", "machine"].map(directory => fixedLayoutEntries(join(f.machine.stateRoot, directory)).filter(entry => !entry.path.endsWith("state.db-shm"))),
    keys: FakeKeyringEntry.snapshot(),
  });
  const before = snapshot();
  assert.equal(before.registry.activeProfileId, fresh.active.profileId);
  assert.ok(before.keys.some(([account]) => account === `Relay:${before.registry.installationId}:${fresh.active.profileId}`));
  assert.ok(!before.keys.some(([account]) => account === `Relay:${before.registry.installationId}:${original.active.profileId}`));
  for (const credential of [original.credential, fresh.credential]) {
    const response = await erase(restarted, original.confirmation, credential);
    assert.equal(response.status, 409);
    assert.deepEqual(PublicProfileStateSchema.parse(await response.json()), { state: "refused", code: "PROFILE_SESSION_STALE" });
    assert.deepEqual(snapshot(), before);
    assert.deepEqual([f.journal, f.stage, f.journal + ".account-deletion.tmp"].map(path => existsSync(path)), [false, false, false]);
  }
});
