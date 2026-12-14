import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, onTestFailed, vi } from "vitest";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores, restoreNewestPersonBackup } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireSharedRuntimeAdmission, RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, isWorkerCustodyDroppedTable } from "../../../../src/backend/storage/sqlite/migrations.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { restoreSchema22WorkerCustodyFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { prepareUnenrolledPredecessor, releaseAdmissionFixture, releaseAdmissionFixtures } from "../../../support/helpers/admission-fixture.js";
import { createDashboardChildTestWorld, fixtureWorkerLaunch, type RealChildRecord } from "../../../support/helpers/backend/dashboard-child-world.js";
import { startAdmissionFixture } from "../../../support/helpers/backend/start-admission-world.js";
import { takeStoppedProfileBackupFixture } from "../../../support/helpers/storage/backup-fixtures.js";

const children = createDashboardChildTestWorld(() => { releaseAdmissionFixtures(); }, root => { releaseAdmissionFixture(root); });
afterEach(children.cleanup, 30_000);

const hostFacts = { primaryDisplay: null };
const login = { email: "fixture@ucsd.edu", password: "disposable-fixture-password" };
const START = { workflowId: "person-lookup", submissions: [{ emplId: "10873698" }], dryRun: false };

function startCommand(plan: ReturnType<typeof StartPlanWireSchema.parse>, requestedAt = systemClock.now().toISOString()) {
  return { commandId: randomUUID(), family: "start", type: "start-run", requestedAt, requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints };
}

function query<T>(path: string, read: (raw: DatabaseSync) => T): T {
  const raw = new DatabaseSync(path, { readOnly: true });
  try { return read(raw); } finally { raw.close(); }
}

it("boots a person restored from a schema-21 backup through the startup upgrade, then one worker runs a new start to done with no custody refusal", async () => {
  const start = systemClock.monotonicMs();
  const phases: { phase: string; elapsedMs: number }[] = [];
  const mark = (phase: string) => {
    phases.push({ phase, elapsedMs: Math.round(systemClock.monotonicMs() - start) });
  };
  const records: RealChildRecord[] = [];
  mark("initial dashboard");
  onTestFailed(() => {
    mark("failure report");
    const exits = records.map(({ child }) => ({ code: child.exitCode, signal: child.signalCode }));
    process.stderr.write(`custody boot ${JSON.stringify({ phases, exits })}\n`);
  });
  const before = await startAdmissionFixture();
  const { workspace, path, stateRoot } = before.profile, profileId = before.profile.admission.profileBinding.profileId;
  children.cleanups.push(() => before.profile.close());
  const plan = StartPlanWireSchema.parse(await (await before.post("start-plans", START)).json());
  mark("request refused spawn");
  const queued = CommandResultSchema.parse(await (await before.post("commands", startCommand(plan, before.clock.now().toISOString()))).json());
  assert.ok(queued.state === "applied" && queued.workerStartup === undefined, JSON.stringify(queued));
  mark(`first command replied after ${String(before.spawns())} spawns`);
  await vi.waitFor(() => assert.equal(before.startupFaults().length, 1));
  mark(`startup refusal observed after ${String(before.spawns())} spawns`);
  const [stale] = before.context.database.authority.runs.listByWorkflow("person-lookup");
  assert.ok(stale?.lifecycle.state === "queued");
  await before.dashboard.stop(); await before.runtime.logout.close(); await before.profile.closeController();
  mark("prepare schema 21");
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  children.cleanups.push(() => lifetime.close());
  assert.ok(![3938, 3939, 5174].includes(lifetime.port));
  const stopped = acquireEntrypointAdmission(workspace, "exclusive", lifetime), owner = stopped.profiles.admitProfile(profileId);

  const raw = new DatabaseSync(path);
  try {
    raw.exec("PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE; PRAGMA defer_foreign_keys=ON");
    restoreSchema22WorkerCustodyFixture(raw);
    raw.exec("UPDATE database_states SET schema_version=21; PRAGMA user_version=21; COMMIT");
    assert.equal(inspectNativeAuthority(raw, 21).schemaVersion, 21);
  } finally { raw.close(); }

  prepareUnenrolledPredecessor(stopped, profileId);
  const backups = join(stateRoot, "backups", "authority");
  const manifests = () => readdirSync(backups).filter(name => name.endsWith(".manifest.json")).map(name => AuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(backups, name), "utf8"))));
  try {
    mark("backup");
    assert.equal((await takeStoppedProfileBackupFixture(owner, systemClock)).state, "verified");
    assert.deepEqual(manifests().map(manifest => manifest.schemaVersion), [21]);
  } finally { owner.release(); stopped.release(); }
  mark("restore");
  const repair = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime), operation = repair.machine.maintenanceOperation();
  try {
    const repaired = repair.profiles.admitStoppedProfileRepair(profileId, operation);
    try {
      const restored = await restoreNewestPersonBackup(repaired, operation, systemClock);
      assert.deepEqual([restored.state, restored.schemaVersion], ["restored", 21]);
    } finally { repaired.release(); }
  } finally { repair.release(); }
  query(path, database => { assert.equal(inspectNativeAuthority(database, 21).schemaVersion, 21); });

  mark("startup upgrade");
  await initializeRegisteredPersonStores(workspace, lifetime, hostFacts, systemClock);
  mark("verify custody migration");
  assert.ok(manifests().every(manifest => manifest.schemaVersion === 21), "the upgrade's own backup is the restored schema-21 store");
  query(path, database => {
    assert.equal(inspectNativeAuthority(database).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    assert.deepEqual(database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => String(row.name)).filter(isWorkerCustodyDroppedTable), []);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(database.prepare("SELECT count(*) AS count FROM runs WHERE id=?").get(stale.envelope.runId)?.count, 0);
    assert.equal(database.prepare("SELECT count(*) AS count FROM deleted_runs WHERE run_id=?").get(stale.envelope.runId)?.count, 1);
  });

  mark("sign in");
  const machine = acquireSharedRuntimeAdmission(workspace, lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock: systemClock, hostFacts });
  children.cleanups.push(async () => { await runtime.logout.close(); machine.release(); });
  const active = runtime.storage.session.signIn({ ...login, at: systemClock.now().toISOString() });
  assert.equal(active.state, "active", JSON.stringify(active));
  if (active.state !== "active") throw new Error("restored profile sign-in refused");
  const context = runtime.storage.selectedContext(active.token);
  const faults: string[] = [];
  const spawn = children.realStubSpawner(records, lifetime);
  function observedSpawn(request: Parameters<typeof spawn>[0]) {
    const ordinal = String(records.length + 1);
    mark(`spawn ${ordinal} requested`);
    const port = spawn(request);
    const child = port.nativeProcess;
    child?.once("spawn", () => { mark(`spawn ${ordinal} started`); });
    child?.on("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "kind" in message && message.kind === "worker-ready") {
        mark(`spawn ${ordinal} ready`);
      }
    });
    child?.once("exit", () => { mark(`spawn ${ordinal} exited`); });
    return port;
  }
  mark("compose restored dashboard");
  const dashboard = await composeDashboardRuntime({ lifetimeLock: lifetime, admission: machine, profile: { runtime, token: active.token }, repoRoot: workspace,
    isolation: rebuildRuntimeIsolation, env: {}, backendPortOverride: 0, frontendPortOverride: 0, preflightRunnerFactory: healthyRuntimePreflightRunners,
    workerProcess: { launch: fixtureWorkerLaunch(lifetime), spawn: observedSpawn, faultSink: line => { faults.push(line); } } });
  let running = true;
  children.cleanups.push(async () => { if (running) await dashboard.stop(); });
  assert.ok(![3938, 3939, 5174].includes(dashboard.port));
  const origin = `http://127.0.0.1:${String(dashboard.port)}`;
  const post = (route: string, body: unknown) => fetch(`${origin}/api/v1/${route}`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

  mark("plan new start");
  const fresh = StartPlanWireSchema.parse(await (await post("start-plans", START)).json());
  assert.deepEqual(fresh.refused, []);
  mark("submit new start");
  const started = CommandResultSchema.parse(await (await post("commands", startCommand(fresh))).json());
  assert.equal(started.state, "applied", JSON.stringify(started));
  const runs = () => context.database.authority.runs.listByWorkflow("person-lookup");
  const output = () => JSON.stringify({ runs: runs().map(run => [run.envelope.runId, run.lifecycle]), spawns: records.map(record => record.argv.join(" ")), faults });
  mark("wait for terminal run");
  await children.waitFor(() => runs().some(run => run.lifecycle.state === "terminal"), "the post-upgrade run to settle", output, 60_000);
  mark("verify terminal run");
  const [run] = runs();
  assert.equal(runs().length, 1, output());
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", output());
  assert.equal(run.claimGeneration, 1);
  assert.equal(context.database.authority.runResults.get(run.envelope.runId)?.runId, run.envelope.runId);
  assert.equal(records.length, 1, `one ensure spawns one worker: ${output()}`);
  assert.deepEqual(faults, []);
  assert.doesNotMatch(output(), /RUNTIME_CUSTODY_UNCERTAIN|PROFILE_[A-Z_]*_UNPROVED|WORKER_SUPERVISOR_FAILED|RUN_QUEUED_WORKER_UNAVAILABLE/u);

  const [child] = records; assert.ok(child?.pid !== undefined);
  mark("shutdown");
  await dashboard.stop(); running = false;
  mark("verify clean exit");
  assert.equal(children.pidAlive(child.pid), false);
  assert.deepEqual([child.child.exitCode, child.child.signalCode], [0, null], "the stop is observed as the worker's own clean exit");
  query(join(dirname(path), "timeline.db"), timeline => {
    assert.ok(timeline.prepare("SELECT id FROM timeline_events WHERE run_id=? LIMIT 1").get(run.envelope.runId));
  });
  for (const opened of [path, backups]) assert.ok(realpathSync(opened).startsWith(realpathSync(workspace)));
});
