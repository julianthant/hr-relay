import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { randomUUID } from "node:crypto";
import { composeSelectedProfileStorage } from "../../../src/backend/app/composition/profile-runtime.js";
import { workerPoolMember } from "../../../src/models/run/worker-slot.js";
import type { LogoutRetentionContext } from "./logout-retention-cases.js";

export async function runLogoutSeedCase({ scenario, workspace, profileId, nonce, machine, wall, path, fields, readOperation }: LogoutRetentionContext): Promise<never> {
  const { createProfileSessionPorts } = await import("../../../src/backend/profiles/profile-session.js");
  const { registerBoundProfile } = await import("../helpers/admission-fixture.js");
  const { startFixtureLogWriter } = await import("../helpers/storage/captured-logs.js");
  const { session, settlement } = createProfileSessionPorts({ machineRoot: machine.stateRoot, admission: machine, clock: wall,
    activity: { hasUnquiescedWork: () => true }, prepareLogout: () => {
      assert.ok(database); return { source: database.logout.capturePendingLogoutSource(), intentFailed(error: unknown): never { throw error; } };
    } });
  const active = session.openInstallationPerson(fields);
  assert.ok(active.state === "active", "source child sign-in refused");
  const admission = machine.profiles.admitProfile(profileId); registerBoundProfile(admission, machine);
  const context = composeSelectedProfileStorage({ machineAdmission: machine, admission,
    credentials: createCredentialStore({ admission, stateRoot: admission.stateRoot }), clock: wall, hostFacts: { primaryDisplay: null } });
  const database = context.database;
  await using ownedLogs = await startFixtureLogWriter(database, path, admission.stateRoot);
  const { run, worker } = await claimLogoutRun(database, { wall, path, fields });
  const intent = scenario.endsWith("-unknown") ? await parkLogoutWrite(database, run, fields.at) : undefined;
  await ownedLogs.finish();
  const collisionOperationId = scenario === "logout-seed-predecessor-collision" ? randomUUID() : undefined;
  let collisionCommandId: string | undefined;
  if (scenario.startsWith("logout-seed-predecessor")) {
    const { captureProfileCredentialFixture, installPredecessorProfileCredentials } = await import("../helpers/predecessor-profile-credentials.js");
    const valueId = randomUUID();
    if (collisionOperationId !== undefined) {
      const { lifecycleCommandId } = await import("../../../src/rules/identity/identifiers.js");
      collisionCommandId = lifecycleCommandId("logout-crash", { operationId: collisionOperationId, runId: run.envelope.runId, version: run.version });
    }
    installPredecessorProfileCredentials(captureProfileCredentialFixture(admission), "Old Fixture Signer", valueId, collisionCommandId);
    fs.writeFileSync(join(workspace, `.logout-predecessor-${nonce}.json`), JSON.stringify({ valueId, collisionCommandId }), { mode: 0o600, flag: "wx" });
  }
  const { default: crypto } = await import("node:crypto");
  const uuid = crypto.randomUUID;
  if (collisionOperationId !== undefined) { crypto.randomUUID = () => collisionOperationId; syncBuiltinESMExports(); }
  try { assert.equal(settlement.beginErasure(active.token, { at: fields.at }).state, "cancelling"); }
  finally { crypto.randomUUID = uuid; syncBuiltinESMExports(); }
  const operation = readOperation(); assert.equal(operation.sessionGeneration, active.epoch);
  if (collisionOperationId !== undefined) assert.equal(operation.operationId, collisionOperationId);
  fs.writeFileSync(join(workspace, `.logout-source-${nonce}.json`), JSON.stringify({ nonce, operationId: operation.operationId,
    runId: run.envelope.runId, workerId: worker.workerId, processId: process.pid, intent, epoch: active.epoch,
    version: run.version, claimGeneration: run.claimGeneration, member: workerPoolMember(worker.member) }), { mode: 0o600, flag: "wx", flush: true });
  process.kill(process.pid, "SIGKILL"); throw new Error("source crash did not terminate child");
}

type LogoutSeedDatabase = ReturnType<typeof composeSelectedProfileStorage>["database"];

async function claimLogoutRun(database: LogoutSeedDatabase, { wall, path, fields }: Pick<LogoutRetentionContext, "wall" | "path" | "fields">) {
  const { testAdmittedWorker } = await import("../fixtures/run-lifecycle-fixtures.js");
  const { QUEUED_RUN } = await import("../fixtures/phase1f-run-fixtures.js");
  const { RunEnvelopeSchema } = await import("../../../src/models/run/envelope.js");
  const { personLookupDescriptor } = await import("../helpers/registered-workflows.js");
  const { RunRecordService, requireLifecycleApplied } = await import("../../../src/backend/runs/lifecycle/run-record-service.js");
  const { createTimelineEmitter } = await import("../../../src/backend/storage/events/timeline-emitter.js");
  const { runQueuedSpanEvent } = await import("../../../src/backend/runs/commands/run-queued-span.js");
  const { protectedSubjectDisplay } = await import("../../../src/backend/runs/start/protected-input.js");
  const { retainedRunProtectedBindings } = await import("../../../src/models/write-safety/protected-input.js");
  const { LOCAL_OPERATOR_ACTOR_ID } = await import("../../../src/rules/identity/ids.js");
  const worker = testAdmittedWorker(database, wall, { path, workflow: personLookupDescriptor.id, poolIndex: 1, browserSystems: [] });
  const activeConfig = database.authority.runtimeConfig.get(); assert.ok(activeConfig);
  const runtimeConfig = { generation: activeConfig.generation, settingsRevision: activeConfig.settingsRevision,
    settingsFingerprint: activeConfig.settingsFingerprint, configFingerprint: activeConfig.configFingerprint };
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock: wall });
  const lifecycle = new RunRecordService({ database, clock: wall, ids: { uuid: randomUUID },
    resolveDescriptor: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined,
    publishQueued: run => {
      emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID,
        ...protectedSubjectDisplay(retainedRunProtectedBindings(run), () => ({ title: "Synthetic logout run" })) }));
    } });
  const created = requireLifecycleApplied(lifecycle.create({ commandId: randomUUID(), code: "pl", matchKey: "logout-source-child",
    workflow: personLookupDescriptor.id, descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
    configFingerprint: activeConfig.configFingerprint, configSnapshotId: activeConfig.configSnapshotId, resolvedInstance: RunEnvelopeSchema.parse(QUEUED_RUN.envelope).resolvedInstance,
    priority: "bulk", shape: "single", dryRun: false, input: QUEUED_RUN.input, runtimeConfig }));
  const claimed = requireLifecycleApplied(lifecycle.claimNext({ commandId: randomUUID(), workflow: personLookupDescriptor.id,
    workerId: worker.workerId, runtimeConfig }));
  assert.equal(claimed.envelope.runId, created.envelope.runId);
  const claim = { workerId: worker.workerId, claimGeneration: claimed.claimGeneration };
  requireLifecycleApplied(lifecycle.workerTransition({ commandId: randomUUID(), runId: claimed.envelope.runId, claim,
    lifecycle: { state: "validating", workerId: worker.workerId, claimedAt: fields.at, heartbeatAt: fields.at } }));
  const run = requireLifecycleApplied(lifecycle.workerTransition({ commandId: randomUUID(), runId: claimed.envelope.runId, claim,
    lifecycle: { state: "running", workerId: worker.workerId, claimedAt: fields.at, heartbeatAt: fields.at, currentNodeId: "crm-dates" } }));
  return { run, worker };
}

async function parkLogoutWrite(database: LogoutSeedDatabase, run: Awaited<ReturnType<typeof claimLogoutRun>>["run"], at: string) {
  const { fenceWriteFixture } = await import("../helpers/write-fence-fixture.js");
  const { WRITE_INTENT_ATTEMPTING, WRITE_ATTEMPT } = await import("../fixtures/phase1c-contract-fixtures.js");
  const { deriveWriteBindingProofDigest } = await import("../../../src/rules/write-safety/write-safety.js");
  const proof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId: run.envelope.runId, attempt: run.envelope.attempt,
    afterPrepareSpanPath: `${run.envelope.traceId}/crm-dates/prepare` }, bindingProofDigest = deriveWriteBindingProofDigest(proof);
  const input = { ...WRITE_INTENT_ATTEMPTING, writeIntentId: randomUUID(), workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId, runId: run.envelope.runId, runAttempt: run.envelope.attempt, bindingProof: proof, bindingProofDigest,
    fencedAt: at, createdAt: at, updatedAt: at };
  fenceWriteFixture(database, { intent: input, attempt: { ...WRITE_ATTEMPT, writeIntentId: input.writeIntentId, runId: input.runId,
    runAttempt: input.runAttempt, bindingProof: proof, bindingProofDigest, fencedAt: at, recordedAt: at } });
  const attempting = database.authority.writeIntents.get(input.writeIntentId); assert.ok(attempting);
  const { deriveWriteAuthorityReason } = await import("../../../src/rules/write-safety/write-authority-reason.js");
  return database.authority.writeIntents.parkAttempt({ writeIntentId: attempting.writeIntentId, generation: attempting.generation,
    expectedVersion: attempting.version, code: "unknown", message: "Synthetic unresolved logout write", now: at,
    authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic unresolved logout write") });
}
