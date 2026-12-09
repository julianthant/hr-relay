import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import * as profiles from "../../../../../src/backend/app/composition/profile-runtime.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { activeLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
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

it("drains an owned claimed worker under its admitted epoch before public logout revokes it", async () => {
  const f = await createBoundProfileFixture(), clock = manualClock(new Date("2026-11-04T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), spawned = Promise.withResolvers<void>();
  const actual = (await vi.importActual<typeof profiles>("../../../../../src/backend/app/composition/profile-runtime.js")).composeProfileRuntime;
  let context: ReturnType<ReturnType<typeof actual>["storage"]["selectedContext"]> | undefined;
  const factory = vi.spyOn(profiles, "composeProfileRuntime").mockImplementation(input => {
    const runtime = actual(input);
    return { ...runtime,
      storage: { ...runtime.storage, selectedContext(token) { context = runtime.storage.selectedContext(token); return context; },
        async prepareSelectedContext(token) { context = await runtime.storage.prepareSelectedContext(token); return context; } },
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
        // Only the drained member holds its stop; the member the fresh login boots exits on stop.
        child = new ScriptedWorkerChild(7001, request, { ready: true, exitOnStop: child !== undefined, reply: () => ({ state: "done", result: null }) });
        spawned.resolve(); return child; } } });
    const origin = `http://127.0.0.1:${app.port}`;
    const post = (path: string, body: unknown, credential?: string) => fetch(`${origin}/api/v1/${path}`, { method: "POST",
      headers: { origin, "content-type": "application/json", ...(credential === undefined ? {} : { "x-relay-session": credential }) }, body: JSON.stringify(body) });
    const login = await post("profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    assert.equal(login.status, 200); assert.equal(PublicProfileStateSchema.parse(await login.json()).state, "active");
    const credential = login.headers.get("x-relay-session") ?? undefined; assert.ok(credential); assert.ok(context);
    const profileId = f.machine.readProfileRegistry().activeProfileId; assert.ok(profileId);
    workerOwner = f.machine.profiles.admitProfile(profileId);
    worker = AuthorityDatabase.open(workerOwner, { path: f.path, busyTimeoutMs: 250, migrationOwner: "logout-worker-fixture" }, clock,
      undefined, undefined, undefined, createCredentialStore({ admission: workerOwner, stateRoot: f.stateRoot }));
    const logWriter = activeLogWriter(f.path); assert.ok(logWriter);
    worker.bindLogPublisher(logWriter.publish);
    const plan = StartPlanWireSchema.parse(await (await post("start-plans", { workflowId: "person-lookup", submissions: [{ emplId: "10873698" }], dryRun: false }, credential)).json());
    const starting = post("commands", { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "run-start", family: "start", type: "start-run",
      target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }, credential);
    const early = await Promise.race([spawned.promise.then(() => undefined), starting.then(response => response.clone())]);
    if (early !== undefined) throw new Error(`start settled before its worker spawned: ${await early.text()}`);
    const member = worker.authority.workerSlots.list("person-lookup")[0]; assert.ok(member);
    assert.equal(CommandResultSchema.parse(await (await starting).json()).state, "applied");
    const service = new RunRecordService({ database: worker, clock, ids: { uuid: randomUUID }, publishQueued() { throw new Error("no fixture enqueue"); } });
    const claimed = requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workflow: "person-lookup", workerId: member.workerId,
      runtimeConfig: selectRunRuntime(worker.authority) }));
    assert.equal(claimed.lifecycle.state, "claimed");
    const epoch = f.machine.readProfileRegistry().sessionGeneration;
    logout = post("profile/logout", {}, credential);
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
    assert.equal(response.status, 200); assert.equal(PublicProfileStateSchema.parse(await response.json()).state, "signed-out");
    assert.equal(f.machine.readProfileRegistry().sessionGeneration, epoch + 1);
    assert.throws(() => context?.admission.assertProfileRuntime());
    const next = await post("profile/sign-in", { email: "fixture@ucsd.edu", password: "disposable-fixture-password" });
    assert.equal(next.status, 200); assert.equal(PublicProfileStateSchema.parse(await next.json()).state, "active");
    assert.equal(context.database.authority.runs.admission().state, "open", "fresh login must not inherit the prior generation's drain hold");
  } catch (error) { primary = error; }
  const failures: unknown[] = primary === undefined ? [] : [primary];
  release.resolve();
  worker?.close(); workerOwner?.release();
  if (!exited) child?.exit(0, null);
  if (logout !== undefined) await logout.catch(error => { failures.push(error); });
  try { await app?.stop(); } catch (error) { failures.push(error); }
  if (context !== undefined) { try { await context.account.close(); context.database.close(); context.admission.release(); } catch (error) { failures.push(error); } }
  factory.mockRestore();
  try { await f.close(); } catch (error) { failures.push(error); }
  if (failures.length > 0) throw new AggregateError(failures, "logout worker proof or owned fixture closure failed");
});
