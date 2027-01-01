import { composeDashboardApplication } from "../../../../support/helpers/backend/public-profile-shell.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import * as storageCompose from "../../../../../src/backend/app/composition/profile-runtime.js";
import { ProfileSessionRefusedError } from "../../../../../src/backend/profiles/profile-errors.js";
import { profileProcessQuery } from "../../../../../src/backend/storage/maintenance/process-closure.js";
import * as profileSession from "../../../../../src/backend/profiles/profile-session.js";
import { createProfileRegistry } from "../../../../../src/backend/profiles/registry.js";
import { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../../src/models/config/protected-settings.js";
import { DuoReenrolStateSchema, PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture as fixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";
import { runtimeLifetimeLock } from "../../../../support/helpers/backend/runtime-lifetime.js";

const OPERATION = "00000000-0000-4000-8000-000000000010";
const ATTEMPT = "00000000-0000-4000-8000-000000000011";
const DOORS: readonly (readonly [string, unknown])[] = [
  ["begin", {}],
  ["read", { operationId: OPERATION }],
  ["browser", { operationId: OPERATION }],
  ["reopen", { operationId: OPERATION, generation: 0 }],
  ["portal", { operationId: OPERATION }],
  ["start", { operationId: OPERATION, method: "key" }],
  ["confirm", { operationId: OPERATION, method: "key", attemptId: ATTEMPT, operatorConfirmed: true }],
  ["cancel-attempt", { operationId: OPERATION, method: "key", attemptId: ATTEMPT }],
  ["cancel", { operationId: OPERATION }],
  ["commit", { operationId: OPERATION }],
];

async function boot(onboardingDuo: ReturnType<typeof syntheticOnboardingDuo> = syntheticOnboardingDuo()) {
  const f = await fixture();
  const runtime = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, isolation: rebuildRuntimeIsolation, repoRoot: f.root,
    backendPortOverride: 0, onboardingDuo, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  const base = `http://127.0.0.1:${String(runtime.port)}`;
  return { f, runtime, base, stop: async () => { await runtime.stop(); f.machine.release(); rmSync(f.root, { recursive: true, force: true }); } };
}

async function signedIn(base: string) {
  const ready = await readyPublicSignUp(base);
  const finished = await ready.finish();
  const state = PublicProfileStateSchema.parse(await finished.json());
  assert.equal(state.state, "active");
  if (state.state !== "active") throw new Error("active session required");
  const credential = finished.headers.get("x-relay-session") ?? undefined;
  assert.ok(credential);
  return { post: ready.post, credential, state };
}

it("rediscovers cancellation after an Account edit and reload against the same dashboard", async () => {
  const provider = syntheticOnboardingDuo();
  const start = vi.spyOn(provider, "start");
  const dashboard = await boot(provider);
  try {
    const first = createDashboardClient({ baseUrl: dashboard.base });
    const account = createDashboardClient({ baseUrl: dashboard.base });
    const active = await first.readProfileSession();
    assert.ok(active.state === "active" && active.duoState === "not-set-up");
    assert.deepEqual(await account.readProfileSession(), active);
    const save = async (entries: { ucpathUserId?: { set: string }; ucpathPassword: { set: string } }) => {
      const { protectedSettings } = await account.editableSettings();
      assert.equal(protectedSettings.state, "available");
      const result = await account.executeCommand({
        commandId: randomUUID(), requestedAt: new Date().toISOString(), requestedBy: "local-operator", source: "settings-surface",
        family: "settings", type: "apply-protected-settings", target: { expectedRevision: protectedSettings.readback.revision },
        payload: { protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(), entries },
      });
      assert.equal(result.state, "applied");
    };
    await save({ ucpathUserId: { set: "fixture" }, ucpathPassword: { set: "synthetic-initial" } });
    const opened = await first.beginProfileDuoReenrol();
    assert.equal(opened.methods.key.state, "idle");
    await save({ ucpathPassword: { set: "synthetic-revised" } });
    const reloaded = createDashboardClient({ baseUrl: dashboard.base });
    const resumed = await reloaded.readProfileSession();
    assert.ok(resumed.state === "active" && resumed.duoState === "not-set-up");
    assert.deepEqual([resumed.profileId, resumed.epoch], [active.profileId, active.epoch]);
    const before = dashboard.f.machine.machine.readProfileOperations();
    const recovered = await reloaded.beginProfileDuoReenrol();
    assert.deepEqual([recovered.operationId, recovered.cancelOnly, recovered.methods.key.state], [opened.operationId, true, "unavailable"]);
    assert.deepEqual(dashboard.f.machine.machine.readProfileOperations(), before);
    const cancelled = await reloaded.cancelProfileDuoReenrol({ operationId: recovered.operationId });
    assert.deepEqual(cancelled, resumed);
    assert.deepEqual(dashboard.f.machine.machine.readProfileOperations(), []);
    assert.deepEqual((await reloaded.readProfileDuoKeys({ profileId: resumed.profileId, epoch: resumed.epoch })).keys, []);
    assert.equal(start.mock.calls.length, 0);
    assert.notEqual((await reloaded.beginProfileDuoReenrol()).operationId, recovered.operationId);
  } finally { await dashboard.stop(); }
});

it("refuses every Duo re-enrolment route without the session credential or the mutation guard, then returns the session result", async () => {
  let generation = 0;
  let database: AuthorityDatabase | undefined;
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const profile = compose(input);
    return { ...profile, storage: { ...profile.storage, selectedContext(token) {
      const context = profile.storage.selectedContext(token);
      database = context.database;
      return context;
    }, async prepareSelectedContext(token) { const context = await profile.storage.prepareSelectedContext(token); database = context.database; return context; } } };
  });
  const synthetic = syntheticOnboardingDuo();
  const started = await boot({ ...synthetic,
    browserState() { return { state: "closed", generation }; },
    async recoverBrowser() { generation += 1; },
  });
  try {
    const { post, credential, state } = await signedIn(started.base);
    for (const [route, body] of DOORS) {
      const path = `/api/v1/profile/duo/reenrol/${route}`;
      const foreignCredential = await post(path, body, "active.foreign");
      assert.deepEqual([route, foreignCredential.status, await foreignCredential.json()], [route, 409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
      const missingOrigin = await fetch(`${started.base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-relay-session": credential }, body: JSON.stringify(body) });
      assert.equal(missingOrigin.status, 403, route);
      assert.equal(z.object({ code: z.string() }).parse(await missingOrigin.json()).code, "OPERATOR_MUTATION_ORIGIN_REFUSED");
      const plain = await fetch(`${started.base}${path}`, { method: "POST", headers: { origin: started.base, "content-type": "text/plain", "x-relay-session": credential }, body: "not-json" });
      assert.equal(plain.status, 415, route);
      assert.equal(z.object({ code: z.string() }).parse(await plain.json()).code, "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED");
    }
    assert.equal((await post("/api/v1/profile/duo/reenrol/begin", { extra: true }, credential)).status, 400);
    const begun = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.deepEqual([begun.state, begun.profileId, begun.step, begun.methods.key.state], ["duo-reenrol", state.profileId, "duo", "idle"]);
    const read = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/read", { operationId: begun.operationId }, credential)).json());
    assert.deepEqual(read, begun);
    assert.equal((await post("/api/v1/profile/duo/reenrol/read", { operationId: "nope" }, credential)).status, 400);
    assert.equal((await post("/api/v1/profile/duo/reenrol/browser", { operationId: begun.operationId }, credential)).status, 200);
    const reopened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/reopen", { operationId: begun.operationId, generation: 0 }, credential)).json());
    assert.equal(reopened.browser.generation, 1);
    assert.equal((await post("/api/v1/profile/duo/reenrol/portal", { operationId: begun.operationId }, credential)).status, 200);
    const pending = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/start", { operationId: begun.operationId, method: "key" }, credential)).json());
    assert.equal(pending.methods.key.state, "pending");
    const attemptId = pending.methods.key.attemptId;
    assert.ok(attemptId);
    const cancelledAttempt = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/cancel-attempt", { operationId: begun.operationId, method: "key", attemptId }, credential)).json());
    assert.equal(cancelledAttempt.methods.key.state, "unknown");
    const abandoned = PublicProfileStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/cancel", { operationId: begun.operationId }, credential)).json());
    assert.equal(abandoned.state, "active");
    const fresh = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    const startedKey = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/start", { operationId: fresh.operationId, method: "key" }, credential)).json());
    const confirmed = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/confirm", {
      operationId: fresh.operationId, method: "key", attemptId: startedKey.methods.key.attemptId, operatorConfirmed: true }, credential)).json());
    assert.deepEqual([confirmed.methods.key.state, confirmed.step], ["complete", "ready"]);
    assert.ok(database);
    const observe = database.custody.readProfileResourceCustody.bind(database), queued = RunRecordSchema.parse(QUEUED_RUN);
    const custody = vi.spyOn(database.custody, "readProfileResourceCustody").mockImplementation(() => ({ ...observe(), runs: [queued] }));
    try {
      const refusal = await post("/api/v1/profile/duo/reenrol/commit", { operationId: fresh.operationId }, credential);
      assert.equal(refusal.status, 409);
      assert.deepEqual(await refusal.json(), { state: "refused", code: "PROFILE_DUO_REENROL_BUSY",
        busyCounts: { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 } });
    } finally { custody.mockRestore(); }
    const committed = PublicProfileStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/commit", { operationId: fresh.operationId }, credential)).json());
    assert.equal(committed.state, "active", JSON.stringify(committed));
    if (committed.state !== "active") throw new Error("committed re-enrolment required");
    assert.equal(committed.duoState, "ready");
    const gone = await post("/api/v1/profile/duo/reenrol/read", { operationId: fresh.operationId }, credential);
    assert.deepEqual([gone.status, await gone.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
    const foreign = await post("/api/v1/profile/duo/reenrol/begin", {}, "relay-profile-session=foreign");
    assert.deepEqual([foreign.status, await foreign.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
  } finally { await started.stop(); }
});

it("closes an open Duo re-enrolment on cancellation and before a supported deletion reaches a busy drain", async () => {
  const drain = vi.fn<ReturnType<typeof storageCompose.composeProfileRuntime>["logout"]["drainForLogout"]>();
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const profile = compose(input);
    return { ...profile, logout: { ...profile.logout, drainForLogout: drain } };
  });
  const started = await boot();
  try {
    const { post, credential, state } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/start", { operationId: opened.operationId, method: "key" }, credential)).status, 200);
    const operation = join(started.f.machine.stateRoot, "machine", "operations", `${opened.operationId}.json`);
    assert.equal(existsSync(operation), true);
    const cancelled = await post("/api/v1/profile/duo/reenrol/cancel", { operationId: opened.operationId }, credential);
    assert.equal(cancelled.status, 200);
    assert.equal(existsSync(operation), false);
    const login = await fetch(`${started.base}/api/v1/profile/state`);
    const again = PublicProfileStateSchema.parse(await login.json());
    assert.equal(again.state, "active");
    if (again.state !== "active") throw new Error("sign-in after logout required");
    assert.equal(again.profileId, state.profileId);
    const session = login.headers.get("x-relay-session") ?? undefined;
    assert.ok(session);
    const reopened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, session)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/start", { operationId: reopened.operationId, method: "key" }, session)).status, 200);
    const path = join(started.f.machine.stateRoot, "machine", "operations", `${reopened.operationId}.json`);
    assert.equal(existsSync(path), true);
    drain.mockImplementation(async () => {
      assert.equal(existsSync(path), false);
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
    });
    let openAtCheck = false;
    using support = vi.spyOn(profileProcessQuery, "supported").mockImplementation(() => {
      openAtCheck = existsSync(path);
      return true;
    });
    const refused = await post("/api/v1/profile/delete-account", {
      confirmed: true, expectedProfileId: again.profileId, expectedEpoch: again.epoch }, session);
    assert.equal(support.mock.calls.length, 1);
    assert.equal(openAtCheck, true);
    assert.equal(drain.mock.calls.length, 1);
    assert.equal(existsSync(path), false);
    assert.deepEqual([refused.status, await refused.json()], [409, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }]);
    assert.deepEqual(erasureRecords(started.f.root), []);
    const kept = started.f.machine.readProfileRegistry();
    assert.deepEqual([kept.activeProfileId, kept.sessionGeneration], [again.profileId, again.epoch]);
    assert.equal((await fetch(`${started.base}/api/v1/profile/state`, { headers: { "x-relay-session": session } })).status, 200);
  } finally { await started.stop(); }
});

const refusalModes = process.platform === "darwin" ? ["simulated"] : ["current platform", "simulated"];

it.each(refusalModes)("keeps the pending Duo attempt, browser and session intact when account deletion is unsupported (%s)", async mode => {
  const provider = syntheticOnboardingDuo();
  provider.browserState = () => ({ state: "open", generation: 1 });
  const started = await boot(provider);
  try {
    const { post, credential, state } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    const target = { operationId: opened.operationId };
    const key = await post("/api/v1/profile/duo/reenrol/start", { ...target, method: "key" }, credential);
    assert.equal(key.status, 200);
    const pending = DuoReenrolStateSchema.parse(await key.json());
    assert.equal(pending.methods.key.state, "pending");
    assert.equal(pending.browser.state, "open");
    const path = join(started.f.machine.stateRoot, "machine", "operations", `${opened.operationId}.json`);
    const before = readFileSync(path);
    const registry = started.f.machine.readProfileRegistry();
    const readSession = () => fetch(`${started.base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } });
    const active = PublicProfileStateSchema.parse(await (await readSession()).json());
    assert.equal(active.state, "active");
    using cancel = vi.spyOn(provider, "cancel");
    using close = vi.spyOn(provider, "closeBrowser");
    if (mode === "current platform") assert.equal(profileProcessQuery.supported(), false);
    using support = vi.spyOn(profileProcessQuery, "supported");
    if (mode === "simulated") support.mockReturnValue(false);
    const refused = await post("/api/v1/profile/delete-account", {
      confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch }, credential);
    assert.deepEqual([refused.status, await refused.json()], [409, { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" }]);
    assert.equal(support.mock.calls.length, process.platform === "win32" ? 0 : 1);
    assert.deepEqual([cancel.mock.calls.length, close.mock.calls.length], [0, 0]);
    assert.deepEqual(erasureRecords(started.f.root), []);
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(started.f.machine.readProfileRegistry(), registry);
    const read = await post("/api/v1/profile/duo/reenrol/read", target, credential);
    assert.deepEqual(DuoReenrolStateSchema.parse(await read.json()), pending);
    const kept = await readSession();
    assert.equal(kept.status, 200);
    assert.deepEqual(PublicProfileStateSchema.parse(await kept.json()), active);
  } finally { await started.stop(); }
});

function erasureRecords(root: string) {
  const journal = join(root, ".tracker", "control", "account-deletion.json");
  return [journal, `${journal}.publication.stage`, `${journal}.account-deletion.tmp`]
    .filter(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

async function releaseHeld(started: Awaited<ReturnType<typeof boot>>) {
  try { await started.runtime.stop(); } catch (error) { void error; }
  try { started.f.machine.release(); } catch (error) { void error; }
  rmSync(started.f.root, { recursive: true, force: true });
}

async function assertColdStart(started: Awaited<ReturnType<typeof boot>>, profileId: string) {
  const { root } = started.f, before = started.f.machine.readProfileRegistry();
  await started.runtime.stop();
  await started.f.lifetime.close();
  const lifetime = await runtimeLifetimeLock();
  const machine = RuntimeAdmission.issue.acquireDashboard(root, "exclusive", lifetime);
  try {
    assert.deepEqual(machine.readProfileRegistry(), before);
    const runtime = await composeDashboardApplication({ lifetimeLock: lifetime, admission: machine, isolation: rebuildRuntimeIsolation, repoRoot: root,
      backendPortOverride: 0, onboardingDuo: syntheticOnboardingDuo(), env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
    try {
      const response = await fetch(`http://127.0.0.1:${String(runtime.port)}/api/v1/profile/state`);
      assert.equal(response.status, 200);
      const cold = PublicProfileStateSchema.parse(await response.json());
      assert.ok(cold.state === "active");
      assert.equal(cold.profileId, profileId);
      assert.deepEqual(machine.machine.readProfileOperations(), []);
      assert.deepEqual(erasureRecords(root), []);
    } finally { await runtime.stop(); }
  } finally {
    machine.release();
    await lifetime.close();
  }
}

it("keeps the workspace open when closing a re-enrolment for erasure cannot prove the browser shut", async () => {
  let uncertain = false, generation = 0;
  const synthetic = syntheticOnboardingDuo();
  const started = await boot({ ...synthetic,
    browserState() { return { state: "closed", generation }; },
    async recoverBrowser() {
      uncertain = false;
      generation += 1;
    },
    async closeBrowser(...args) { return uncertain ? { state: "uncertain" } : synthetic.closeBrowser(...args); },
  });
  try {
    const { post, credential, state } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/browser", { operationId: opened.operationId }, credential)).status, 200);
    const operation = join(started.f.machine.stateRoot, "machine", "operations", `${opened.operationId}.json`);
    const held = readFileSync(operation), registry = started.f.machine.readProfileRegistry();
    const assertUntouched = () => {
      assert.deepEqual(erasureRecords(started.f.root), []);
      assert.deepEqual(readFileSync(operation), held);
      assert.deepEqual(started.f.machine.readProfileRegistry(), registry);
    };
    using support = vi.spyOn(profileProcessQuery, "supported").mockReturnValue(true);
    uncertain = true;
    const confirmation = { confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch };
    for (const request of ["first", "repeat"]) {
      const refused = await post("/api/v1/profile/delete-account", confirmation, credential);
      assert.deepEqual([refused.status, await refused.json()], [409, { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" }], request);
      assertUntouched();
      const kept = PublicProfileStateSchema.parse(await (await fetch(`${started.base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
      assert.ok(kept.state === "active");
      assert.deepEqual([kept.profileId, kept.epoch], [state.profileId, state.epoch]);
    }
    assert.equal(support.mock.calls.length, 2);
    const reopened = await post("/api/v1/profile/duo/reenrol/reopen", { operationId: opened.operationId, generation: 0 }, credential);
    assert.equal(reopened.status, 200);
    const cancelled = await post("/api/v1/profile/duo/reenrol/cancel", { operationId: opened.operationId }, credential);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(started.f.machine.readProfileRegistry(), registry);
    assert.deepEqual(erasureRecords(started.f.root), []);
    await assertColdStart(started, state.profileId);
  } finally { await releaseHeld(started); }
});

it("publishes no erase intent when the confirmed session changes while the re-enrolment browser closes", async () => {
  const synthetic = syntheticOnboardingDuo();
  let changeSession = () => {};
  const started = await boot({ ...synthetic, async closeBrowser(...args) {
    changeSession();
    return synthetic.closeBrowser(...args);
  } });
  try {
    const { post, credential, state } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/browser", { operationId: opened.operationId }, credential)).status, 200);
    using support = vi.spyOn(profileProcessQuery, "supported").mockReturnValue(true);
    changeSession = () => {
      changeSession = () => {};
      createProfileRegistry(started.f.machine).advanceSession(state.profileId);
    };
    const refused = await post("/api/v1/profile/delete-account", { confirmed: true, expectedProfileId: state.profileId, expectedEpoch: state.epoch }, credential);
    assert.deepEqual([refused.status, await refused.json()], [409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
    assert.equal(support.mock.calls.length, 1);
    const { activeProfileId, sessionGeneration } = started.f.machine.readProfileRegistry();
    assert.deepEqual([activeProfileId, sessionGeneration], [state.profileId, state.epoch + 1]);
    assert.deepEqual(erasureRecords(started.f.root), []);
  } finally { await releaseHeld(started); }
});

it("serves a writer-lock commit refusal as the typed busy wait without a fault, while an unexpected failure still records one", async () => {
  using sessions = vi.spyOn(profileSession, "createProfileSessionPorts");
  let database: AuthorityDatabase | undefined;
  const compose = storageCompose.composeProfileRuntime;
  using _profileFactory = vi.spyOn(storageCompose, "composeProfileRuntime").mockImplementation(input => {
    const profile = compose(input);
    return { ...profile, storage: { ...profile.storage, selectedContext(token) { const context = profile.storage.selectedContext(token); database = context.database; return context; },
      async prepareSelectedContext(token) { const context = await profile.storage.prepareSelectedContext(token); database = context.database; return context; } } };
  });
  const started = await boot();
  try {
    const { post, credential } = await signedIn(started.base);
    const begun = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    const startedKey = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/start", { operationId: begun.operationId, method: "key" }, credential)).json());
    const confirmed = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/confirm", {
      operationId: begun.operationId, method: "key", attemptId: startedKey.methods.key.attemptId, operatorConfirmed: true }, credential)).json());
    assert.equal(confirmed.step, "ready");
    assert.ok(database);
    const faults = () => {
      const log = readLocalDebugLog(started.f.machine.stateRoot);
      return log.state === "absent" ? 0 : log.records.filter(record => JSON.stringify(record).includes("\"profile-request\"")).length;
    };
    const fence = sessions.mock.calls.find(([input]) => input.idleFence !== undefined)?.[0].idleFence;
    assert.ok(fence);
    const withIdleProfile = fence.withIdleProfile.bind(fence);
    let insideFence = false;
    using _fence = vi.spyOn(fence, "withIdleProfile").mockImplementation((profileId, body) => {
      insideFence = true;
      try { return withIdleProfile(profileId, body); }
      finally { insideFence = false; }
    });
    const transaction = database.withAuthorityTransaction.bind(database);
    for (const [failure, expected] of [
      [new AuthorityWriterBusyError({ cause: new Error("database is locked") }), "busy"],
      [new Error("synthetic-fence-failure"), "fault"],
    ] as const) {
      const before = faults();
      using _transaction = vi.spyOn(database, "withAuthorityTransaction").mockImplementation((...args: Parameters<typeof transaction>) => {
        if (insideFence) throw failure;
        return transaction(...args);
      });
      assert.equal(database.withAuthorityTransaction(() => "competing"), "competing");
      const response = await post("/api/v1/profile/duo/reenrol/commit", { operationId: begun.operationId }, credential);
      const body = PublicProfileStateSchema.parse(await response.json());
      if (expected === "busy") {
        assert.deepEqual([response.status, body], [409, { state: "refused", code: "PROFILE_DUO_REENROL_BUSY" }]);
        assert.equal(faults(), before);
      } else {
        assert.equal(body.state, "error");
        assert.ok(faults() > before);
      }
    }
  } finally { await started.stop(); }
});
