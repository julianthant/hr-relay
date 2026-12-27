import { editStoredProof } from "./stored-proof-edit.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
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
type Interrupted = Awaited<ReturnType<World["interruptedFixture"]>>;

export async function executorHistory(world: World, gap = false) {
  const f = await world.fixture(undefined, undefined, { interrupted: true, nativePaths: true });
  const { service, runtimeConfig, clock } = f;
  const created = world.created(service, { ...f.request, descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint });
  const runId = created.envelope.runId;
  const workerId = "person-lookup-worker-1";
  const acquisition = randomUUID(), validation = randomUUID(), running = randomUUID();
  const claimed = requireLifecycleApplied(service.claimNext({ commandId: acquisition, workflow: f.request.workflow, workerId, runtimeConfig }));
  assert.equal(claimed.envelope.runId, runId);
  const claim = { workerId, claimGeneration: claimed.claimGeneration };
  const now = clock.now().toISOString();
  const owner = { workerId, claimedAt: now, heartbeatAt: now };
  const transition = (commandId: string, lifecycle: unknown) => requireLifecycleApplied(service.workerTransition({ commandId, runId, claim, lifecycle }));
  transition(validation, { ...owner, state: "validating" });
  const initial = transition(running, { ...owner, state: "running" });
  if (gap) assert.equal(f.database.authority.runs.renewClaim({ runId, now, claim }).state, "renewed");
  else transition(randomUUID(), { ...owner, state: "running", currentNodeId: "prepare-input" });
  const run = transition(randomUUID(), { ...owner, state: "running", currentNodeId: "crm-dates" });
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
      const admission = machine.profiles.admitStoppedProfileRepair(profileId, machine.machine.maintenanceOperation());
      try {
        assert.equal(admission.stateRoot, f.root);
        const database = AuthorityDatabase.stopped.openStoppedStartupRecovery(admission, f.clock);
        try {
          const lifecycle = testRunService(database, f.clock);
          reconcileStoppedStartupCrash({ machine, admission, database, lifecycle, clock: f.clock, lock });
          const { runs, writeIntents, writeAttempts, notifications } = database.authority;
          return { run: runs.get(f.recoveryRequest.runId), intents: writeIntents.listByRun(f.recoveryRequest.runId),
            attempts: writeIntents.listByRun(f.recoveryRequest.runId).flatMap(intent => writeAttempts.listByIntent(intent.writeIntentId)),
            warnings: notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).filter(note => note.title === "RUN_STOPPED_WRITE_RECOVERY_UNPROVED") };
        } finally { database.close(); }
      } finally { admission.release(); }
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

export async function earlierCrash(f: Interrupted, pending?: Awaited<ReturnType<typeof attemptingOwnedWrite>>) {
  const intent = pending ?? await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const attempt = f.database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt);
  const parked = requireLifecycleApplied(f.service.recoverCrash(f.recoveryRequest, f.lock));
  assert.equal(parked.lifecycle.state, "parked-write");
  using raw = new DatabaseSync(join(f.root, "state.db"));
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
  return { parked, intent, attempt };
}

export function assertUnprovedPark(f: Fixture, evidence: Awaited<ReturnType<typeof earlierCrash>>,
  workerId: string, other: Interrupted["run"]) {
  assertUnprovedStartup(f, evidence, workerId, other);
  assert.deepEqual(f.database.authority.writeAttempts.get(evidence.intent.currentAttemptId), evidence.attempt);
}

export function assertUnprovedStartup(f: Fixture, { parked, intent }: Awaited<ReturnType<typeof earlierCrash>>,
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

export function removeAudit(f: Fixture, commandId: string) {
  using raw = new DatabaseSync(join(f.root, "state.db"));
  editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
}

export function insertHistory(f: Interrupted, appliedVersion: number, command: { commandId: string }) {
  const { runId, now } = f.recoveryRequest;
  f.database.withAuthorityTransaction(({ lifecycleJournal }) => {
    lifecycleJournal.insertCommand(command);
    lifecycleJournal.insertAudit({ kind: "run-lifecycle", auditId: command.commandId, request: command, completedAt: now, result: { kind: "run", runId, appliedVersion } });
  });
}

export async function pauseHistory(f: Interrupted, withdraw: boolean) {
  const pending = await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const { runId } = f.recoveryRequest;
  const pause = (expectedVersion: number) => requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion }));
  const requested = pause(f.run.version);
  assert.equal(requested.pause?.state, "requested");
  assert.equal(requested.version, f.run.version + 1);
  assert.deepEqual(pause(requested.version), requested);
  const run = withdraw ? requireLifecycleApplied(f.service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: requested.version })) : requested;
  assert.equal(run.version, requested.version + Number(withdraw));
  assert.equal(run.pause?.state, withdraw ? undefined : "requested");
  return earlierCrash({ ...f, run, recoveryRequest: { ...f.recoveryRequest, expectedVersion: run.version } }, pending);
}
