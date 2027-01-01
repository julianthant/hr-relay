import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import * as accounts from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import * as profiles from "../../../../../src/backend/app/composition/profile-runtime.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { ProfileSessionRefusedError } from "../../../../../src/backend/profiles/profile-errors.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import * as closure from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { activeLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { ChatGptCredentialRecordSchema, createChatGptCredentialRepository } from "../../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createCredentialStore } from "../../../../../src/backend/storage/configuration/credential-store.js";
import { RunRecordService, requireLifecycleApplied } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../../src/backend/runs/settings/run-settings.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { ManualScheduler } from "../../../../support/helpers/phase1f-executor-harness.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";

vi.mock("../../../../../src/backend/app/composition/profile-runtime.js", { spy: true });
vi.mock("../../../../../src/backend/accounts/chatgpt-account-service.js", { spy: true });

it("drains an owned claimed worker under its admitted epoch before confirmed erasure revokes it", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-04T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), spawned = Promise.withResolvers<void>();
  const actual = (await vi.importActual<typeof profiles>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  let context: ReturnType<ReturnType<typeof actual>["storage"]["selectedContext"]> | undefined;
  let revokedEpoch: number | undefined;
  const factory = vi.spyOn(profiles, "composeProfileRuntime").mockImplementation(input => {
    const runtime = actual(input);
    return { ...runtime,
      storage: { ...runtime.storage, selectedContext(token) { context = runtime.storage.selectedContext(token); return context; },
        async prepareSelectedContext(token) { context = await runtime.storage.prepareSelectedContext(token); return context; },
        settlement: { ...runtime.storage.settlement, deleteLoggedOutAccount(operationId, attempt) {
          revokedEpoch = f.machine.readProfileRegistry().sessionGeneration;
          runtime.storage.settlement.deleteLoggedOutAccount(operationId, attempt);
        } } },
      activity: { ...runtime.activity, bindSupervisor(token, supervisor) { runtime.activity.bindSupervisor(token, { snapshot: () => supervisor.snapshot(),
        async stopAll(reason) { entered.resolve(); await release.promise; return supervisor.stopAll(reason); } }); } } };
  });
  const scheduler = new ManualScheduler(clock, 0);
  let child: ScriptedWorkerChild | undefined;
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined, worker: AuthorityDatabase | undefined;
  let workerOwner: ReturnType<typeof f.machine.profiles.admitProfile> | undefined, logout: Promise<Response> | undefined, exited = false, primary: unknown;
  try {
    app = await composeDashboardApplication({ lifetimeLock: f.lifetime, admission: f.machine, repoRoot: f.workspace, isolation: rebuildRuntimeIsolation,
      backendPortOverride: 0, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { scheduler, spawn(request) {
        child = new ScriptedWorkerChild(7001, request, { ready: true, exitOnStop: child !== undefined, reply: () => ({ state: "done", result: null }) });
        spawned.resolve(); return child; } } });
    const origin = `http://127.0.0.1:${app.port}`;
    const post = (path: string, body: unknown, credential?: string) => fetch(`${origin}/api/v1/${path}`, { method: "POST",
      headers: { origin, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body) });
    const login = await fetch(origin + "/api/v1/profile/state");
    assert.equal(login.status, 200); assert.equal(PublicProfileStateSchema.parse(await login.json()).state, "active");
    const credential = login.headers.get("x-relay-session") ?? undefined; assert.ok(credential); assert.ok(context);
    const profileId = f.machine.readProfileRegistry().activeProfileId; assert.ok(profileId);
    workerOwner = f.machine.profiles.admitProfile(profileId);
    worker = AuthorityDatabase.open(workerOwner, { path: f.path, busyTimeoutMs: 250, migrationOwner: "logout-worker-fixture" },
      { clock, credentials: createCredentialStore({ admission: workerOwner, stateRoot: f.stateRoot }) });
    const logWriter = activeLogWriter(f.path); assert.ok(logWriter);
    worker.bindLogPublisher(logWriter.publish);
    const plan = StartPlanWireSchema.parse(await (await post("start-plans", { workflowId: "person-lookup", submissions: [{ emplId: "10873698" }], dryRun: false }, credential)).json());
    const starting = post("commands", { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "run-start", family: "start", type: "start-run",
      target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }, credential);
    const early = await Promise.race([spawned.promise.then(() => undefined), starting.then(response => response.clone())]);
    if (early !== undefined) throw new Error(`start settled before its worker spawned: ${await early.text()}`);
    const member = worker.authority.workerSlots.list("person-lookup")[0]; assert.ok(member);
    assert.equal(CommandResultSchema.parse(await (await starting).json()).state, "applied");
    const service = new RunRecordService({ database: worker, clock, ids: { uuid: randomUUID },
      resolveDescriptor: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined, publishQueued() { throw new Error("no fixture enqueue"); } });
    const claimed = requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workflow: "person-lookup", workerId: member.workerId,
      runtimeConfig: selectRunRuntime(worker.authority) }));
    assert.equal(claimed.lifecycle.state, "claimed");
    const epoch = f.machine.readProfileRegistry().sessionGeneration;
    using _host = vi.spyOn(closure.profileProcessQuery, "supported").mockReturnValue(true);
    using census = vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(roots => {
      assert.ok(exited && roots.length > 0);
    });
    logout = post("profile/delete-account", { confirmed: true, expectedProfileId: profileId, expectedEpoch: epoch }, credential);
    await Promise.race([entered.promise, logout.then(response => { throw new Error(`logout returned before the drain barrier: ${response.status}`); })]);
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, epoch, "the running worker must retain its admitted epoch throughout drainage");
    assert.equal(f.machine.readProfileRegistry().activeProfileId, profileId);
    assert.equal(worker.authority.runs.admission().state, "draining");
    const refused = await post("commands", {}, credential);
    assert.equal(refused.status, 401); assert.deepEqual(PublicProfileStateSchema.parse(await refused.json()), { state: "refused", code: "PROFILE_SESSION_STALE" });
    release.resolve();
    const owned = child; assert.ok(owned);
    await vi.waitFor(() => assert.ok(owned.sent.some(message => message.kind === "worker-stop")));
    worker.close(); worker = undefined; workerOwner.release(); workerOwner = undefined;
    exited = true; owned.exit(0, null);
    const response = await logout;
    assert.ok(census.mock.calls.length > 0);
    assert.equal(response.status, 200); assert.equal(PublicProfileStateSchema.parse(await response.json()).state, "signed-out");
    assert.equal(revokedEpoch, epoch + 1);
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, epoch + 2);
    assert.throws(() => context?.admission.assertProfileRuntime());
    const next = await fetch(origin + "/api/v1/profile/state");
    assert.equal(next.status, 200); assert.equal(PublicProfileStateSchema.parse(await next.json()).state, "active");
    assert.equal(context.database.authority.runs.admission().state, "open", "a fresh workspace must not inherit the prior generation's drain hold");
  } catch (error) { primary = error; }
  const failures: unknown[] = primary === undefined ? [] : [primary];
  const closeOwnedResources = async () => {
    release.resolve();
    worker?.close(); workerOwner?.release();
    if (!exited) child?.exit(0, null);
    if (logout !== undefined) await logout.catch(error => { failures.push(error); });
    try { await app?.stop(); } catch (error) { failures.push(error); }
    if (context !== undefined) { try { await context.account.close(); context.database.close(); context.admission.release(); } catch (error) { failures.push(error); } }
    factory.mockRestore();
    try { await f.close(); } catch (error) { failures.push(error); }
  };
  await closeOwnedResources();
  if (failures.length > 0) throw new AggregateError(failures, "logout worker proof or owned fixture closure failed");
});

async function seedAssistantAccount(admission: Parameters<typeof createChatGptCredentialRepository>[0]["admission"]) {
  const repository = createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot });
  const original = ChatGptCredentialRecordSchema.parse({
    schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: "oaiapp_fixture",
    registration: { subject: "synthetic-subject", name: "Synthetic", email: "synthetic@example.com" },
    session: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", idToken: "synthetic-id",
      expiresAt: "2026-11-04T13:00:00.000Z", earliestRefreshAt: null, scopes: [], usePlan: false, usage: "available" },
  });
  await repository.withLock(async transaction => { transaction.replace(original, null); });
  return { repository, original };
}

it.each(["busy command", "unresolved save", "changed custody", "custody changed during Assistant discovery"] as const)("refuses erasure with %s before disconnect or intent and safely reopens the same workspace", async obstruction => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-04T12:00:00.000Z"));
  const actual = (await vi.importActual<typeof profiles>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  const duringDiscovery = obstruction === "custody changed during Assistant discovery";
  using _host = vi.spyOn(closure.profileProcessQuery, "supported").mockReturnValue(true);
  const unresolvedSave = new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED",
    { busyCounts: { runs: 1, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 }, unreadableWriteRunId: QUEUED_RUN.envelope.runId });
  const discoveryEntered = Promise.withResolvers<void>(), releaseDiscovery = Promise.withResolvers<void>();
  const providerCalls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    providerCalls.push(url);
    if (url === "https://auth.openai.com/.well-known/openid-configuration") {
      discoveryEntered.resolve();
      await releaseDiscovery.promise;
      return Response.json({ issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/jwks",
        revocation_endpoint: "https://auth.openai.com/revoke", id_token_signing_alg_values_supported: ["RS256"] });
    }
    assert.equal(url, "https://auth.openai.com/revoke");
    assert.equal(init?.method, "POST");
    revocations++;
    return new Response(null);
  };
  let busy = obstruction === "busy command", revocations = 0, connected = true;
  let selected: ReturnType<ReturnType<typeof actual>["storage"]["selectedContext"]> | undefined;
  const createAccount = (await vi.importActual<typeof accounts>("../../../../../src/backend/accounts/chatgpt-account-service.js")).createChatGptAccountService;
  using _account = vi.spyOn(accounts, "createChatGptAccountService").mockImplementation(input => duringDiscovery ? createAccount({ ...input, fetch: transport }) : ({
    ...createAccount(input),
    async signOut(prepareBoundary) {
      const commit = await prepareBoundary?.();
      commit?.("confirmed", true);
      revocations++;
      connected = false;
      return { state: "signed-out", remoteRevocation: "confirmed" };
    },
  }));
  using _factory = vi.spyOn(profiles, "composeProfileRuntime").mockImplementation(input => {
    const runtime = actual(input);
    const logout = obstruction === "unresolved save" ? { ...runtime.logout, drainForLogout: () => Promise.reject(unresolvedSave) } : runtime.logout;
    return { ...runtime, logout, storage: { ...runtime.storage,
      async prepareSelectedContext(token) {
        const context = await runtime.storage.prepareSelectedContext(token);
        selected = context;
        runtime.activity.registerCommandActivity(token, {
          hasUnquiescedWork: () => busy,
          requestCancellation() {},
          async awaitCancellation() {},
        });
        return context;
      } } };
  });
  const start = (admission: typeof f.machine) => composeDashboardApplication({ lifetimeLock: f.lifetime, admission, repoRoot: f.workspace,
    isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, clock, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
  let app: Awaited<ReturnType<typeof start>> | undefined;
  try {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
    app = await start(f.machine);
    const origin = `http://127.0.0.1:${app.port}`;
    const login = await fetch(origin + "/api/v1/profile/state");
    const active = PublicProfileStateSchema.parse(await login.json());
    assert.equal(login.status, 200, JSON.stringify(active));
    assert.equal(active.state, "active");
    const credential = login.headers.get("x-relay-session");
    assert.ok(credential);
    const registry = f.machine.readProfileRegistry();
    assert.equal(registry.activeProfileId, active.profileId);
    const writer = activeLogWriter(f.path);
    assert.ok(writer);
    assert.ok(selected);
    const close = writer.close.bind(writer);
    const advanceCustody = () => {
      assert.ok(selected);
      const { database } = selected;
      const before = database.custody.readProfileResourceCustody();
      database.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator", dedupeFingerprint: "e".repeat(64), trigger: "failed", channel: "ping",
        status: "unread", snooze: { state: "not-snoozed" }, title: "Fixture notice", summary: "Changed after drain", links: [{ kind: "run", runId: randomUUID() }],
        count: 1, lastSeenAt: clock.now().toISOString(), version: 1, createdAt: clock.now().toISOString(), updatedAt: clock.now().toISOString() });
      if (duringDiscovery) assert.notDeepEqual(database.custody.readProfileResourceCustody(), before);
    };
    if (obstruction === "changed custody") vi.spyOn(writer, "close").mockImplementationOnce(async () => {
      await close();
      advanceCustody();
    });
    const seeded = duringDiscovery ? await seedAssistantAccount(selected.admission) : undefined;
    if (seeded !== undefined) assert.equal(selected.account.readAccount().state, "connected");
    const intent = () => existsSync(join(f.workspace, ".tracker", "control", "account-deletion.json"));
    const erasing = fetch(origin + "/api/v1/profile/delete-account", { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": credential },
      body: JSON.stringify({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: registry.sessionGeneration }) });
    let pendingIntent = false;
    if (duringDiscovery) {
      try {
        await Promise.race([discoveryEntered.promise, erasing.then(response => { throw new Error(`erase returned before discovery: ${response.status}`); })]);
        pendingIntent = intent();
        advanceCustody();
      } finally {
        releaseDiscovery.resolve();
        await erasing;
      }
    }
    const response = await erasing;
    if (seeded !== undefined) {
      const { repository, original } = seeded;
      assert.deepEqual({ pendingIntent, intent: intent(), revocations, credentialPreserved: repository.read()?.revision === original.revision },
        { pendingIntent: false, intent: false, revocations: 0, credentialPreserved: true });
      assert.deepEqual(providerCalls, ["https://auth.openai.com/.well-known/openid-configuration"]);
      assert.deepEqual(repository.read(), original);
    }
    const denial = PublicProfileStateSchema.parse(await response.json());
    assert.equal(response.status, 409);
    assert.equal(denial.state, "refused");
    assert.equal(denial.code, obstruction === "unresolved save" ? "PROFILE_DELETION_SAVE_UNRESOLVED" : "PROFILE_LOGOUT_BLOCKED");
    assert.equal(denial.unreadableWriteRunId, obstruction === "unresolved save" ? QUEUED_RUN.envelope.runId : undefined);
    if (obstruction === "busy command") assert.equal(denial.busyCounts?.commands, 1);
    assert.deepEqual(f.machine.readProfileRegistry(), registry);
    assert.deepEqual({ connected, revocations, intent: intent() },
      { connected: true, revocations: 0, intent: false });

    busy = false;
    await app.stop();
    app = undefined;
    app = await start(acquireEntrypointAdmission(f.workspace, "exclusive", f.lifetime));
    const reopened = await fetch(`http://127.0.0.1:${app.port}/api/v1/profile/state`);
    const state = PublicProfileStateSchema.parse(await reopened.json());
    assert.equal(reopened.status, 200);
    assert.equal(state.state, "active");
    assert.equal(state.profileId, active.profileId);
  } finally {
    busy = false;
    try { await app?.stop(); } finally { await f.close(); }
  }
});
