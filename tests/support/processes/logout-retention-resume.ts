import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import { hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { createCanonicalCredentials } from "../../../src/backend/storage/configuration/canonical-credential-store.js";
import { composeProfileRuntime } from "../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { DatabaseSync } from "node:sqlite";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import type { LogoutRetentionWorld } from "./logout-retention-cases.js";
import { LogoutSettlementSchema } from "../../../src/models/profiles/profile.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../src/models/run/worker.js";
import { WorkerPoolMemberSchema, workerPoolMember } from "../../../src/models/run/worker-slot.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { RunLifecycleCommandRecordSchema, RunLifecycleCommandAuditRecordSchema } from "../../../src/rules/commands/commands.js";
import { withAuthorityDatabaseReadOnly } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { inspectNativeAuthority } from "../../../src/backend/storage/sqlite/authority-inspection.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";

const sourceSchema = z.object({ nonce: z.uuid(), operationId: z.uuid(), runId: z.uuid(), workerId: z.string(), processId: z.number().int().positive(),
  epoch: z.number().int().nonnegative(), version: z.number().int().positive(), claimGeneration: z.number().int().positive(),
  member: WorkerPoolMemberSchema });

export async function runLogoutResumeCase(world: LogoutRetentionWorld) {
  const { profileId, nonce, marker } = world;
  const receipt = readLogoutReceipt(marker);
  assert.equal(receipt.nonce, nonce); assert.equal(receipt.profileId, profileId);
  const settled = await replayLogoutSettlement(world, receipt);
  if (settled === undefined) return;
  await proveLogoutReadback(world, receipt.operationId, settled);
  process.send?.({ scenario: world.scenario, assertionsComplete: true });
}

function readLogoutReceipt(marker: string) {
  return z.strictObject({ nonce: z.uuid(), scenario: z.string(), operationId: z.uuid(), profileId: z.uuid(), phase: z.string(), settlement: LogoutSettlementSchema })
    .parse(JSON.parse(fs.readFileSync(marker, "utf8")));
}

async function replayLogoutSettlement({ scenario, profileId, operations, path, fields, controller, readOperation, operationPath, retainedRegistry, machine, runtime }: LogoutRetentionWorld, receipt: ReturnType<typeof readLogoutReceipt>) {
  let settled = receipt.settlement;
  if (fs.readdirSync(operations).some(name => name.endsWith(".json"))) {
    const operation = readOperation(); assert.equal(operation.operationId, receipt.operationId);
    assert.deepEqual(operation.settlement, receipt.settlement);
    const captured = receipt.settlement;
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (String(to) !== join(operations, `${operation.operationId}.json`)) return;
      const next = readOperation();
      assert.equal(next.operationId, operation.operationId); assert.equal(next.profileId, operation.profileId);
      assert.equal(next.sessionGeneration, operation.sessionGeneration); assert.deepEqual(next.source, operation.source); assert.equal(next.at, operation.at);
      assert.equal(next.phase, operation.phase);
      if (next.settlement === undefined) return;
      assert.deepEqual(next.settlement.requests, captured.requests);
      assert.equal(next.settlement.stoppedAt, captured.stoppedAt); assert.equal(next.settlement.processId, captured.processId);
      assert.equal(next.settlement.before, captured.before);
      if (captured.after !== undefined) assert.equal(next.settlement.after, captured.after);
      assert.ok(next.settlement.phase === "commit-intent" || next.settlement.phase === "done");
      settled = next.settlement;
    };
    syncBuiltinESMExports();
    const authorized = runtime.storage.session.authorizeLogoutContinuation(fields);
    assert.equal(authorized.state, "authorized"); if (authorized.state !== "authorized") throw new Error("logout replay verifier refused");
    assert.equal(authorized.resume().state, "cancelling");
    assert.equal(authorized.resume().state, "refused");
    if (receipt.scenario === "logout-third-image") {
      const before = fs.readFileSync(path), operationBytes = fs.readFileSync(operationPath());
      await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), error => hasUnprovedSourceClosure(error));
      assert.deepEqual(fs.readFileSync(path), before); assert.deepEqual(fs.readFileSync(operationPath()), operationBytes);
      assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
      controller.assertHeld(); assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
      process.send?.({ scenario, assertionsComplete: true }); return;
    }
    await runtime.logout.awaitClosurePreparation(profileId);
    assert.equal(runtime.storage.session.resumeLogout(operation.operationId).state, "signed-out");
  }
  return settled;
}

async function proveLogoutReadback(world: LogoutRetentionWorld, operationId: string, settled: z.infer<typeof LogoutSettlementSchema>) {
  const { workspace, profileId, nonce, operations, path, fields, wall, controller, predecessor } = world;
  let { machine, runtime } = world;
  const registry = machine.readProfileRegistry();
  assert.equal(registry.activeProfileId, null); assert.equal(registry.profiles.find(row => row.profileId === profileId)?.lifecycle, "ready");
  assert.equal(registry.profiles.find(row => row.profileId === profileId)?.credentialState, "saved");
  assert.equal(fs.readdirSync(operations).some(name => name.endsWith(".json")), false);
  const source = sourceSchema.parse(JSON.parse(fs.readFileSync(join(workspace, `.logout-source-${nonce}.json`), "utf8")));
  assert.equal(source.nonce, nonce); assert.equal(source.operationId, operationId);
  assert.equal(registry.sessionGeneration, source.epoch + 1);
  assert.equal(settled.phase, "done"); assert.ok(settled.after);
  const request = CanonicalCrashRecoveryRequestSchema.parse({
    commandId: lifecycleCommandId("logout-crash", { operationId: source.operationId, runId: source.runId, version: source.version }),
    runId: source.runId, expectedVersion: source.version, claim: { workerId: source.workerId, claimGeneration: source.claimGeneration },
    now: settled.stoppedAt });
  assert.deepEqual(settled.requests, [request]);
  if (predecessor) {
    await runtime.logout.close(); machine.release();
    await initializeRegisteredPersonStores(workspace, controller, { primaryDisplay: null }, wall);
    machine = acquireEntrypointAdmission(workspace, "shared", controller);
    runtime = composeProfileRuntime({ admission: machine, clock: wall, hostFacts: { primaryDisplay: null } });
  }
  const fresh = runtime.storage.session.signIn(fields);
  assert.equal(fresh.state, "active"); if (fresh.state !== "active") throw new Error("completed logout readback sign-in refused");
  assert.equal(fresh.profileId, profileId); assert.equal(fresh.epoch, source.epoch + 2);
  const admission = machine.profiles.admitProfile(fresh.profileId);
  const database = AuthorityDatabase.open(admission, { path, openMode: "storage-doctor-read-only-no-migrate", busyTimeoutMs: 250, migrationOwner: "logout-readback" }, wall,
    undefined, undefined, undefined, createCredentialStore({ admission, stateRoot: admission.stateRoot }));
  try {
    proveRecoveredRun({ database, admission, path, source, request, settled });
    if (predecessor) {
      const { authenticateDocument } = await import("../../../src/backend/storage/configuration/credential-store.js");
      const frame = createCanonicalCredentials(admission).readRecord("protected"); assert.ok(frame);
      const document = authenticateDocument(frame.value);
      const marker = z.strictObject({ valueId: z.uuid(), collisionCommandId: z.uuid().optional() }).parse(JSON.parse(fs.readFileSync(join(workspace, `.logout-predecessor-${nonce}.json`), "utf8")));
      assert.equal(document.retiredLegacy.valueIds.includes(marker.valueId), true);
      assert.equal(document.record.entries.ucpathUserId?.value, fields.email);
      assert.equal(document.record.entries.ucpathPassword?.value, fields.password);
    }
  } finally { database.close(); admission.release(); }
  if (predecessor) await provePredecessorRestart({ ...world, machine, runtime });
}

async function provePredecessorRestart({ protectedPath, path, runtime, machine, controller, workspace, wall }: LogoutRetentionWorld) {
  const credentials = fs.readFileSync(protectedPath);
  const journal = new DatabaseSync(path, { readOnly: true });
  let commands: unknown;
  try { commands = journal.prepare("SELECT * FROM commands ORDER BY id").all(); } finally { journal.close(); }
  await runtime.logout.close(); machine.release(); await controller.close();
  const second = await RuntimeLifetimeLock.acquire(0);
  try {
    await initializeRegisteredPersonStores(workspace, second, { primaryDisplay: null }, wall);
    assert.deepEqual(fs.readFileSync(protectedPath), credentials);
    const readback = new DatabaseSync(path, { readOnly: true });
    try { assert.deepEqual(readback.prepare("SELECT * FROM commands ORDER BY id").all(), commands); } finally { readback.close(); }
  } finally { await second.close(); }
}

function proveRecoveredRun({ database, admission, path, source, request, settled }: {
  database: AuthorityDatabase;
  admission: RuntimeAdmission;
  path: string;
  source: z.infer<typeof sourceSchema>;
  request: z.infer<typeof CanonicalCrashRecoveryRequestSchema>;
  settled: z.infer<typeof LogoutSettlementSchema>;
}) {
  const command = RunLifecycleCommandRecordSchema.parse(database.authority.lifecycleJournal.getCommand(request.commandId));
  const expectedCommand = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", commandId: request.commandId, operation: "recover-crash",
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0recover-crash\0${canonicalJsonStringify(request)}`), request,
    fence: { kind: "terminal", expectedVersion: source.version, workerId: source.workerId, claimGeneration: source.claimGeneration }, recordedAt: settled.stoppedAt });
  assert.deepEqual(command, expectedCommand);
  const audit = RunLifecycleCommandAuditRecordSchema.parse(database.authority.lifecycleJournal.findAuditByCommand(request.commandId));
  assert.deepEqual(audit, { kind: "run-lifecycle", auditId: request.commandId, request: expectedCommand,
    result: { kind: "run", runId: source.runId, appliedVersion: source.version + 1 }, completedAt: settled.stoppedAt });
  const run = database.authority.runs.get(source.runId); assert.ok(run);
  assert.equal(run.version, source.version + 1); assert.equal(run.claimGeneration, source.claimGeneration); assert.equal(run.updatedAt, settled.stoppedAt);
  assert.equal(run.lifecycle.state, "terminal"); if (run.lifecycle.state !== "terminal") throw new Error("logout recovery did not terminate source run");
  assert.equal(run.lifecycle.outcome, "failed"); assert.equal(run.lifecycle.endedAt, settled.stoppedAt);
  const failureId = lifecycleCommandId("crash-failure", request.commandId);
  assert.equal(run.lifecycle.failureId, failureId);
  assert.equal(database.authority.failures.get(failureId)?.code, "RUN_INTERRUPTED_BY_CRASH");
  assert.ok(database.authority.runResults.get(source.runId));
  const slot = database.authority.workerSlots.get(source.workerId); assert.ok(slot);
  assert.deepEqual(workerPoolMember(slot), source.member);
  const eventId = lifecycleCommandId("timeline-lifecycle", request.commandId), event = database.authority.timelineEvents.get(eventId); assert.ok(event);
  assert.equal(event.occurredAt, settled.stoppedAt); assert.equal(event.recordedAt, settled.stoppedAt);
  assert.equal(event.payload.kind, "span"); if (event.payload.kind !== "span") throw new Error("logout recovery event is not a run span");
  assert.equal(event.payload.event.t, "span.ended"); assert.equal(event.payload.event.pid, settled.processId);
  assert.equal(event.payload.event.ts, settled.stoppedAt); assert.equal(event.payload.event.kind, "run");
  if (event.payload.event.kind !== "run") throw new Error("logout recovery event is not a run terminal span");
  assert.equal(event.payload.event.runId, source.runId);
  withAuthorityDatabaseReadOnly(admission, path, native => {
    assert.equal(inspectNativeAuthority(native).authorityContentFingerprint, settled.after);
    assert.deepEqual(native.prepare("SELECT id FROM runs ORDER BY id").all().map(row => row.id), [source.runId]);
    assert.deepEqual(native.prepare("SELECT id FROM worker_slots ORDER BY id").all().map(row => row.id), [source.workerId]);
    assert.deepEqual(native.prepare("SELECT id FROM commands WHERE family='run-lifecycle' AND json_extract(request_json,'$.operation')='recover-crash' AND json_extract(request_json,'$.request.runId')=? ORDER BY id").all(source.runId).map(row => row.id), [request.commandId]);
    assert.deepEqual(native.prepare("SELECT id FROM command_audits WHERE command_id=? ORDER BY id").all(request.commandId).map(row => row.id), [request.commandId]);
    assert.deepEqual(native.prepare("SELECT id FROM run_failures WHERE run_id=? ORDER BY id").all(source.runId).map(row => row.id), [failureId]);
    assert.deepEqual(native.prepare("SELECT run_id FROM run_results WHERE run_id=?").all(source.runId).map(row => row.run_id), [source.runId]);
    assert.deepEqual(native.prepare("SELECT id FROM run_evidence WHERE run_id=? AND json_extract(payload_json,'$.payload.kind')='span' AND json_extract(payload_json,'$.payload.event.t')='span.ended' ORDER BY id").all(source.runId).map(row => row.id), [eventId]);
  });
}
