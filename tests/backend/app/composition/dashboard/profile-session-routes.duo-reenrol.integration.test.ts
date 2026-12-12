import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import * as storageCompose from "../../../../../src/backend/app/composition/profile-runtime.js";
import * as profileSession from "../../../../../src/backend/profiles/profile-session.js";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { DuoReenrolStateSchema, PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { syntheticOnboardingDuo } from "../../../../support/helpers/admission-fixture.js";
import { publicProfileShellFixture as fixture, readyPublicSignUp } from "../../../../support/helpers/backend/public-profile-shell.js";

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
      const missingCredential = await post(path, body);
      assert.deepEqual([route, missingCredential.status, await missingCredential.json()], [route, 409, { state: "refused", code: "PROFILE_SESSION_STALE" }]);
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

it("closes an open Duo re-enrolment on logout and before a non-macOS account deletion refusal", async () => {
  const started = await boot();
  try {
    const { post, credential, state } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/start", { operationId: opened.operationId, method: "key" }, credential)).status, 200);
    const operation = join(started.f.machine.stateRoot, "machine", "operations", `${opened.operationId}.json`);
    assert.equal(existsSync(operation), true);
    const loggedOut = PublicProfileStateSchema.parse(await (await post("/api/v1/profile/logout", {}, credential)).json());
    assert.deepEqual(loggedOut, { state: "signed-out", signUpRequired: false });
    assert.equal(existsSync(operation), false);
    const login = await post("/api/v1/profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    const again = PublicProfileStateSchema.parse(await login.json());
    assert.equal(again.state, "active");
    if (again.state !== "active") throw new Error("sign-in after logout required");
    assert.equal(again.profileId, state.profileId);
    const session = login.headers.get("x-relay-session") ?? undefined;
    assert.ok(session);
    if (process.platform !== "darwin") {
      const reopened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, session)).json());
      assert.equal((await post("/api/v1/profile/duo/reenrol/start", { operationId: reopened.operationId, method: "key" }, session)).status, 200);
      const deletedResponse = await post("/api/v1/profile/delete-account", {
        confirmed: true, expectedProfileId: again.profileId, expectedEpoch: again.epoch }, session);
      const deleted = PublicProfileStateSchema.parse(await deletedResponse.json());
      assert.equal(existsSync(join(started.f.machine.stateRoot, "machine", "operations", `${reopened.operationId}.json`)), false);
      assert.deepEqual(deleted, { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
    }
  } finally { await started.stop(); }
});

it("leaves the session signed in when closing a re-enrolment for logout cannot prove the browser shut", async () => {
  let uncertain = false;
  const synthetic = syntheticOnboardingDuo();
  const started = await boot({ ...synthetic, async closeBrowser(...args) {
    return uncertain ? { state: "uncertain" } : synthetic.closeBrowser(...args);
  } });
  try {
    const { post, credential } = await signedIn(started.base);
    const opened = DuoReenrolStateSchema.parse(await (await post("/api/v1/profile/duo/reenrol/begin", {}, credential)).json());
    assert.equal((await post("/api/v1/profile/duo/reenrol/browser", { operationId: opened.operationId }, credential)).status, 200);
    uncertain = true;
    const logout = await post("/api/v1/profile/logout", {}, credential);
    assert.deepEqual([logout.status, await logout.json()], [409, { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" }]);
    const still = PublicProfileStateSchema.parse(await (await fetch(`${started.base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
    assert.equal(still.state, "active");
    const deleting = await post("/api/v1/profile/delete-account", { confirmed: true, expectedProfileId: still.state === "active" ? still.profileId : opened.profileId,
      expectedEpoch: still.state === "active" ? still.epoch : 1 }, credential);
    assert.deepEqual([deleting.status, await deleting.json()], [409, { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" }]);
    const kept = PublicProfileStateSchema.parse(await (await fetch(`${started.base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
    assert.equal(kept.state, "active");
  } finally {
    try { await started.runtime.stop(); } catch (error) { void error; }
    try { started.f.machine.release(); } catch (error) { void error; }
    rmSync(started.f.root, { recursive: true, force: true });
  }
});

it("serves a writer-lock commit refusal as the typed busy wait without a fault, while an unexpected failure still records one", async () => {
  using sessions = vi.spyOn(profileSession, "createProfileSession");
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
      const spy = vi.spyOn(database, "withAuthorityTransaction").mockImplementation((...args: Parameters<typeof transaction>) => {
        if (insideFence) throw failure;
        return transaction(...args);
      });
      try {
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
      } finally { spy.mockRestore(); }
    }
  } finally { await started.stop(); }
});
