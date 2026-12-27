import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { testAdmittedWorker, testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { assertSubmitResolution, createSubmit, interruptSubmit } from "./startup-crash-submit.js";
import { WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../fixtures/write-sequencer-contracts.js";
import { attemptingOwnedWrite } from "./worker-lifetime-world.js";
import type { createRunRecordServiceTestWorld } from "./run-record-service-world.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import type { WriteIntentRecord, WriteAttemptRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { reconcileStartupCrash, reconcileStoppedStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { requireLifecycleApplied, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type RoundTrip = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function crashInput({ database, clock, profile }: Pick<RoundTrip, "database" | "clock" | "profile">) {
  const lifecycle = new RunRecordService({ database, clock, ids: sequentialIdFactory("f"), publishQueued: () => {} });
  return { machine: profile.machine, admission: profile.admission, database, clock, lifecycle, lock: profile.lifetime };
}

export function startAfterCrash(h: Pick<RoundTrip, "database" | "clock" | "profile">): void {
  reconcileStartupCrash(crashInput(h));
}

const message = `RUN_CRASH_WRITE_UNRESOLVED: ${ERROR_CATALOG.RUN_CRASH_WRITE_UNRESOLVED.text}`;
const crashReason = () => deriveWriteAuthorityReason("interrupted-write", "authority-row", "worker-exited-before-receipt");

export function interruptedIntent(intent: WriteIntentRecord, now: string) {
  return intent.status === "attempting" ? { ...intent, status: "parked", version: intent.version + 1, updatedAt: now,
    parkedCode: "unknown", message, authorityReason: crashReason() } : intent;
}

export function interruptedAttempt(attempt: WriteAttemptRecord, now: string) {
  return attempt.outcome.state === "attempting" ? { ...attempt, recordedAt: now, outcome: { state: "parked", code: "unknown", message, authorityReason: crashReason() } } : attempt;
}

type World = ReturnType<typeof createRunRecordServiceTestWorld>;
type Fixture = Awaited<ReturnType<World["fixture"]>>;
type Interrupted = Pick<Awaited<ReturnType<World["interruptedFixture"]>>,
  "database" | "run" | "clock" | "service" | "recoveryRequest" | "root" | "lock" | "machine" | "admission" | "closeController">;

function releaseFirstClaim(world: World, f: Fixture) {
  const run = world.runningRun(f.service, f.request, f.runtimeConfig);
  assert.ok(run.lifecycle.state === "running" && run.lifecycle.currentNodeId === "crm-dates");
  const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
  const released = requireLifecycleApplied(f.service.workerTransition({ commandId: randomUUID(), runId: run.envelope.runId,
    claim, expectedVersion: run.version, lifecycle: { state: "queued" } }));
  assert.equal(released.lifecycle.state, "queued");
  const { member } = testAdmittedWorker(f.database, f.clock, { path: join(f.root, "state.db"), workflow: f.request.workflow, poolIndex: 2, browserSystems: [] });
  assert.notEqual(member.workerId, claim.workerId);
  return { runId: run.envelope.runId, workerId: member.workerId };
}

type InvalidClaim = "late claimed" | "wrong worker" | "wrong generation" | "wrong version";

function insertInvalidClaim(f: Fixture, run: Interrupted["run"], history: InvalidClaim) {
  assert.ok(run.lifecycle.state === "claimed" || run.lifecycle.state === "validating");
  const { runId } = run.envelope;
  const now = f.clock.now().toISOString();
  const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
  assert.equal(f.database.authority.runs.renewClaim({ runId, now, claim }).state, "renewed");
  const commandId = randomUUID();
  const owner = history === "wrong generation" ? { ...claim, claimGeneration: claim.claimGeneration + 1 } : claim;
  const lifecycle = { ...run.lifecycle, state: "claimed", workerId: history === "wrong worker" ? "person-lookup-worker-2" : claim.workerId };
  const request = { commandId, runId, claim: owner, lifecycle, expectedVersion: run.version + Number(history === "wrong version") };
  const command = { kind: "run-lifecycle", commandId, operation: "worker-transition", request, recordedAt: now,
    fence: { kind: "claim", ...owner }, requestFingerprint: runLifecycleRequestFingerprint("worker-transition", request) };
  insertHistory({ database: f.database, recoveryRequest: { runId, now } }, run.version + 1, command);
}

type History = InvalidClaim | "prior pause" | "direct" | "pending" | "withdrawn" | "gap" | "claimed" | "reclaimed" | "stop" | "early stop" | "early pause" | "resume at node" | "reclaimed paused";

function interruptedBeforeNode(history: History) {
  return history === "early pause" || history === "early stop" || history === "resume at node" || history === "reclaimed paused";
}

function withdrawal(history: History) {
  return history === "withdrawn" || history === "resume at node";
}

function claimExecutorRun(world: World, f: Fixture, history: History) {
  const { service, runtimeConfig } = f;
  const reclaim = history === "reclaimed" || history === "reclaimed paused";
  const submit = withdrawal(history);
  const workflow = submit ? WRITE_FIXTURE_WORKFLOW_ID : f.request.workflow;
  const { runId, workerId } = submit ? createSubmit(f) : reclaim ? releaseFirstClaim(world, f) : { workerId: "person-lookup-worker-1",
    runId: world.created(service, { ...f.request, descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint }).envelope.runId };
  const acquisition = randomUUID(), validation = randomUUID(), running = randomUUID();
  const claimed = requireLifecycleApplied(service.claimNext({ commandId: acquisition, workflow, workerId, runtimeConfig }));
  assert.equal(claimed.envelope.runId, runId);
  assert.equal(claimed.claimGeneration, reclaim ? 2 : 1);
  return { submit, runId, workerId, acquisition, validation, running, claimed };
}

export async function executorHistory(world: World, history: History = "direct") {
  const f = await world.fixture(undefined, undefined, { interrupted: true, nativePaths: true });
  const { service, clock } = f;
  const { submit, runId, workerId, acquisition, validation, running, claimed } = claimExecutorRun(world, f, history);
  const claim = { workerId, claimGeneration: claimed.claimGeneration };
  const now = clock.now().toISOString();
  const owner = { workerId, claimedAt: now, heartbeatAt: now };
  const transition = (commandId: string, lifecycle: unknown) => requireLifecycleApplied(service.workerTransition({ commandId, runId, claim, lifecycle }));
  if (history === "claimed") {
    const repeated = requireLifecycleApplied(service.workerTransition({ commandId: randomUUID(), runId, claim,
      expectedVersion: claimed.version, lifecycle: claimed.lifecycle }));
    assert.equal(repeated.version, claimed.version + 1);
  }
  if (history === "prior pause") {
    const requested = requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId, expectedVersion: claimed.version }));
    assert.equal(requested.pause?.state, "requested");
    const resumed = requireLifecycleApplied(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: requested.version }));
    assert.equal(resumed.pause, undefined);
  }
  if (history === "late claimed") insertInvalidClaim(f, transition(randomUUID(), { ...owner, state: "validating" }), history);
  if (history === "wrong worker" || history === "wrong generation" || history === "wrong version") insertInvalidClaim(f, claimed, history);
  transition(validation, { ...owner, state: "validating" });
  const initial = transition(running, { ...owner, state: "running" });
  if (history === "gap") assert.equal(f.database.authority.runs.renewClaim({ runId, now, claim }).state, "renewed");
  else if (!submit) transition(randomUUID(), { ...owner, state: "running", currentNodeId: "prepare-input" });
  const currentNodeId = submit ? WRITE_FIXTURE_NODE_ID : interruptedBeforeNode(history) ? "other-node" : "crm-dates";
  const run = history === "resume at node" ? initial : transition(randomUUID(), { ...owner, state: "running", currentNodeId });
  return { ...f, run, lock: f.lifetime, acquisition, validation, running, initial,
    recoveryRequest: { commandId: randomUUID(), runId, claim, expectedVersion: run.version, now } };
}

export async function stoppedCrash(f: Interrupted, damaged = false) {
  const context = f.machine.readInstallationContext();
  assert.ok(context);
  const { profileId } = f.admission.profileBinding;
  await f.closeController();
  const lock = await RuntimeLifetimeLock.acquire(0);
  try {
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(context.workspace, lock);
    try {
      const inspect = () => AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
      if (damaged) {
        assert.throws(inspect, /authority table write_attempts failed native record validation: .*write_attempts-row-created_at-mismatch/u);
        return;
      }
      inspect();
      return recoverStopped(f, machine, profileId, lock);
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

function recoverStopped(f: Interrupted, machine: RuntimeAdmission, profileId: string, lock: RuntimeLifetimeLock) {
  const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
  try {
    assert.equal(admission.stateRoot, f.root);
    const database = AuthorityDatabase.stopped.openStoppedStartupRecovery(admission, f.clock);
    try {
      const lifecycle = testRunService(database, f.clock);
      reconcileStoppedStartupCrash({ machine, admission, database, lifecycle, clock: f.clock, lock });
      const { runs, writeIntents, writeAttempts, notifications } = database.authority;
      const intents = writeIntents.listByRun(f.recoveryRequest.runId);
      const run = runs.get(f.recoveryRequest.runId);
      if (run?.envelope.workflow === WRITE_FIXTURE_WORKFLOW_ID && run.envelope.parent === undefined) {
        assertSubmitResolution(database, f.clock, run);
      }
      return { run, intents,
        receipts: database.authority.evidenceReceipts.listByRun(f.recoveryRequest.runId),
        confirmations: database.authority.confirmedTransactionSources.select({ runId: f.run.envelope.runId, from: "0001-01-01", to: "9999-12-31" }).eventIds,
        attempts: intents.flatMap(intent => writeAttempts.listByIntent(intent.writeIntentId)),
        warnings: notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).filter(note => note.title === "RUN_STOPPED_WRITE_RECOVERY_UNPROVED") };
    } finally { database.close(); }
  } finally { admission.release(); }
}

function beforeCrash(f: Interrupted, history: History) {
  const { runId, claim, now, expectedVersion } = f.recoveryRequest;
  if (history === "pending" || history === "withdrawn") return pauseHistory(f, history === "withdrawn");
  const stop = history === "early stop" || history === "stop";
  if (!stop && !interruptedBeforeNode(history)) return f.run;
  if (stop) {
    const cancel = (version: number) => requireLifecycleApplied(f.service.transition({ commandId: randomUUID(), runId, expectedVersion: version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } }));
    const stopped = cancel(expectedVersion);
    assert.equal(stopped.cancelRequested, true);
    assert.deepEqual(cancel(stopped.version), stopped);
    if (history === "stop") return stopped;
  } else pauseHistory(f, false);
  const currentNodeId = history === "resume at node" ? WRITE_FIXTURE_NODE_ID : "crm-dates";
  const atNode = requireLifecycleApplied(f.service.workerTransition({ commandId: randomUUID(), runId, claim, expectedVersion: expectedVersion + 1,
    lifecycle: { state: "running", workerId: claim.workerId, claimedAt: now, heartbeatAt: now, currentNodeId } }));
  if (history !== "resume at node") return atNode;
  const resumed = requireLifecycleApplied(f.service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: atNode.version }));
  assert.equal(resumed.pause, undefined);
  assert.equal(resumed.version, atNode.version + 1);
  return resumed;
}

export async function stageEarlierCrash(Database: typeof DatabaseSync, f: Interrupted, history: History = "direct") {
  const evidence = withdrawal(history) ? await interruptSubmit(f, beforeCrash(f, history)) : await stageOwnedWrite(f, history);
  using raw = new Database(join(f.root, "state.db"));
  restoreEarlierFence(raw, evidence.intent, evidence.attempt);
  return evidence;
}

async function stageOwnedWrite(f: Interrupted, history: History) {
  const intent = await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const attempt = f.database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt);
  const expectedVersion = beforeCrash(f, history).version;
  const parked = requireLifecycleApplied(f.service.recoverCrash({ ...f.recoveryRequest, expectedVersion }, f.lock));
  assert.equal(parked.lifecycle.state, "parked-write");
  return { parked, intent, attempt };
}

export function restoreEarlierFence(raw: DatabaseSync, intent: Extract<WriteIntentRecord, { status: "attempting" }>, attempt: WriteAttemptRecord) {
  const guards = raw.prepare("SELECT sql FROM sqlite_schema WHERE name IN ('write_attempts_immutable','write_intents_no_retry')").all();
  assert.equal(guards.length, 2);
  raw.exec("BEGIN; DROP TRIGGER write_attempts_immutable; DROP TRIGGER write_intents_no_retry");
  assert.equal(raw.prepare("UPDATE write_intents SET status='attempting', payload_json=?, updated_at=? WHERE id=?")
    .run(canonicalJsonStringify(intent), intent.updatedAt, intent.writeIntentId).changes, 1);
  assert.equal(raw.prepare("UPDATE write_attempts SET payload_json=?, created_at=? WHERE id=?")
    .run(canonicalJsonStringify(attempt), attempt.recordedAt, intent.currentAttemptId).changes, 1);
  for (const guard of guards) {
    assert.ok(typeof guard.sql === "string");
    raw.exec(guard.sql);
  }
  raw.exec("COMMIT");
}

export function assertUnprovedPark(f: Fixture, evidence: Awaited<ReturnType<typeof stageEarlierCrash>>,
  workerId: string, other: Interrupted["run"]) {
  assertUnprovedStartup(f, evidence, workerId, other);
  assert.deepEqual(f.database.authority.writeAttempts.get(evidence.intent.currentAttemptId), evidence.attempt);
}

export function assertUnprovedStartup(f: Fixture, { parked, intent }: Awaited<ReturnType<typeof stageEarlierCrash>>,
  workerId: string, other: Interrupted["run"]) {
  const { authority } = f.database;
  const { runId } = parked.envelope;
  const now = f.clock.now().toISOString();
  const events = authority.timelineEvents.page({ runId });
  const credentialKey = "cd".repeat(32);
  assert.equal(authority.duoCeremonyLeases.acquire({ credentialKey, workerId, system: "ucpath", now, ttlMs: 60000 }).state, "acquired");
  const start = () => reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
  start();
  assert.equal(authority.failures.listByRun(other.envelope.runId)[0]?.code, "RUN_INTERRUPTED_BY_CRASH");
  assert.equal(authority.duoCeremonyLeases.get(credentialKey)?.state, "released");
  const notes = authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  assert.deepEqual(notes.filter(note => note.title === "RUN_STOPPED_WRITE_RECOVERY_UNPROVED").map(note => note.links), [[{ kind: "run", runId }]]);
  f.clock.advanceWall(1000);
  start();
  assert.deepEqual(authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notes);
  assert.deepEqual(authority.runs.get(runId), parked);
  assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), intent);
  assert.deepEqual(authority.timelineEvents.page({ runId }), events);
}

export function insertHistory(f: { database: AuthorityDatabase; recoveryRequest: { runId: string; now: string } },
  appliedVersion: number, command: { commandId: string }) {
  const { runId, now } = f.recoveryRequest;
  f.database.withAuthorityTransaction(({ lifecycleJournal }) => {
    lifecycleJournal.insertCommand(command);
    lifecycleJournal.insertAudit({ kind: "run-lifecycle", auditId: command.commandId, request: command, completedAt: now, result: { kind: "run", runId, appliedVersion } });
  });
}

function pauseHistory(f: Interrupted, withdraw: boolean) {
  const { runId } = f.recoveryRequest;
  const pause = (expectedVersion: number) => requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion }));
  const requested = pause(f.run.version);
  assert.equal(requested.pause?.state, "requested");
  assert.equal(requested.version, f.run.version + 1);
  assert.deepEqual(pause(requested.version), requested);
  const run = withdraw ? requireLifecycleApplied(f.service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: requested.version })) : requested;
  assert.equal(run.version, requested.version + Number(withdraw));
  assert.equal(run.pause?.state, withdraw ? undefined : "requested");
  return run;
}
