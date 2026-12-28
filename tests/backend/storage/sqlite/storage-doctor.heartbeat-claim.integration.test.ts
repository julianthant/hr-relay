import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { it, vi } from "vitest";
import { z } from "zod";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "../../../../src/backend/app/composition/worker-compose.js";
import { claimWithPreflight } from "../../../../src/backend/app/preflight/worker-admission.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { PreflightObservationSchema, requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { createPreflightAdmission, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { workflowProjections } from "../../../../src/workflow-kit/workflow.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { createWorkerDirectiveTestWorld } from "../../../support/helpers/backend/worker-directive-world.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

function emitQueued(database: AuthorityDatabase, clock: Clock, run: RunRecord) {
  const e = run.envelope;
  createTimelineEmitter({ repository: database.authority.timelineEvents, clock }).emit({
    t: "run.queued", kind: "run", ts: e.enqueuedAt, workflow: e.workflow, runId: e.runId, attempt: e.attempt,
    traceId: e.traceId, spanPath: e.traceId, itemId: e.itemId, shape: e.shape, priority: e.priority, dryRun: e.dryRun,
    actorId: "local-operator", title: "Heartbeat claim fixture", descriptorVersion: e.descriptorVersion,
    contractFingerprint: e.contractFingerprint, resolvedInstance: e.resolvedInstance,
    configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId,
  });
}

type HeartbeatMode = "interval" | "during" | "process" | "twelve" | "work";
type Harness = Awaited<ReturnType<ReturnType<typeof createWorkerDirectiveTestWorld>["loopHarness"]>>;
type Peer = { runId: string; workerId: string; claimGeneration: number; renew: () => void };
type DoctorCounts = { observations: number; passesWithPeerCommits: number; reprepared: number[] };

function enqueueEmitted(h: Harness, run: unknown): RunRecord {
  const a = h.authority;
  const enqueued = a.database.authority.runs.enqueue(run);
  assert.equal(enqueued.state, "inserted");
  emitQueued(a.database, a.clock, enqueued.record);
  return enqueued.record;
}

function claimPeers(h: Harness, runtimeConfig: ReturnType<typeof selectRunRuntime>, peerCount: number): Peer[] {
  const a = h.authority;
  const peers: Peer[] = [];
  for (let index = 0; index < peerCount; index += 1) {
    enqueueEmitted(h, personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
    const peer = testAdmittedWorker(a.database, a.clock, {
      path: a.path, workflow: personLookupDescriptor.id, poolIndex: index + 2,
      browserSystems: workflowProjections(personLookupDescriptor).systems,
    });
    const peerRun = requireLifecycleApplied(h.deps.lifecycle.claimNext({
      commandId: randomUUID(), workflow: personLookupDescriptor.id, workerId: peer.workerId, runtimeConfig,
    }));
    assert.equal(peerRun.claimGeneration, 1);
    const held = { workerId: peer.workerId, claimGeneration: peerRun.claimGeneration };
    const runId = peerRun.envelope.runId;
    peers.push({ runId, workerId: peer.workerId, claimGeneration: peerRun.claimGeneration, renew: () => {
      requireLifecycleApplied(h.deps.lifecycle.renewClaim({ commandId: randomUUID(), runId, claim: held }));
    } });
  }
  return peers;
}

const PeerFailedSchema = z.strictObject({ type: z.literal("failed"), message: z.string() });

async function peerMessage<S extends z.ZodType>(child: ChildProcess, success: S): Promise<z.infer<S>> {
  const message: unknown = (await once(child, "message", { signal: AbortSignal.timeout(20_000) }))[0];
  const failed = PeerFailedSchema.safeParse(message);
  if (failed.success) throw new Error(failed.data.message);
  return success.parse(message);
}

function forkPeer(h: Harness): ChildProcess {
  return fork(fileURLToPath(new URL("../../../support/processes/owner-image-heartbeat-peer.ts", import.meta.url)),
    [String(h.authority.profile.lifetime.port)],
    { execArgv: ["--import", testProcessImport()], stdio: ["ignore", "inherit", "inherit", "ipc"] });
}

async function startPeerProcess(h: Harness, child: ChildProcess, first: Peer, mode: HeartbeatMode): Promise<void> {
  const a = h.authority;
  const heard = peerMessage(child, z.strictObject({ type: z.literal("listening") }));
  await a.profile.lifetime.share(child);
  await heard;
  child.send({
    workspace: a.profile.workspace, profileId: a.profile.admission.profileBinding.profileId, path: a.path,
    now: a.clock.now().toISOString(), runId: first.runId, workerId: first.workerId, claimGeneration: first.claimGeneration,
    ...(mode === "work" ? { work: true } : {}),
  });
  await peerMessage(child, z.strictObject({ type: z.literal("ready") }));
}

function renewPeersDuringReadonlyReads(peers: Peer[], progress: { renewed: number }): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original prepare with the database receiver.
  const prepare = DatabaseSync.prototype.prepare;
  let renewing = false;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function renewDuringRead(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    if (!renewing && (this.location() ?? "").includes("relay-readonly-authority-") && progress.renewed < peers.length) {
      renewing = true;
      try { while (progress.renewed < peers.length) peers[progress.renewed++]?.renew(); }
      finally { renewing = false; }
    }
    return prepare.apply(this, args);
  });
}

function storageDoctor(h: Harness): AuthorityHealthPreflightRunner {
  const a = h.authority;
  return new AuthorityHealthPreflightRunner(a.profile.admission, {
    stateRootTrustAnchor: a.profile.workspace, stateRoot: a.stateRoot, authorityPath: a.path,
    backupDirectory: join(a.stateRoot, "backups", "authority"), busyTimeoutMs: 250,
  }, a.clock, boundProfileCredentials(a.profile.admission), a.database.backup);
}

type HealthPass = { h: Harness; mode: HeartbeatMode; doctor: AuthorityHealthPreflightRunner; counts: DoctorCounts; renew: () => void };
type HealthCheck = Parameters<AuthorityHealthPreflightRunner["run"]>[0];

async function runHealthPasses(pass: HealthPass, check: HealthCheck) {
  const { h, mode, doctor, counts, renew } = pass;
  const peerOverlapPassLimit = mode === "process" || mode === "work" ? 32 : 1;
  let observation: Awaited<ReturnType<AuthorityHealthPreflightRunner["run"]>> | undefined;
  for (let index = 0; index < peerOverlapPassLimit; index += 1) {
    counts.observations++;
    const startedAt = h.authority.database.getMeta().authorityGeneration;
    const checking = doctor.run(check);
    if (mode === "during") renew();
    observation = await checking;
    if (observation.state !== "healthy") return observation;
    if (h.authority.database.getMeta().authorityGeneration > startedAt) {
      counts.passesWithPeerCommits++;
      break;
    }
  }
  if (observation === undefined) throw new Error("storage doctor produced no observation");
  return observation;
}

function heartbeatAdmission(pass: HealthPass) {
  return createPreflightAdmission({
    clock: pass.h.authority.clock, scheduler: pass.h.scheduler, validate() {},
    runners: () => PREFLIGHT_CHECKS.filter(spec => requiredPreflightChecks(["executor.run"]).includes(spec.id)).map(spec => ({
      check: spec.id, kind: spec.runner,
      async run(check) {
        if (spec.id !== "authority.health") return { check: spec.id, state: "healthy", summary: "Fixture healthy" };
        return runHealthPasses(pass, check);
      },
    })),
  });
}

async function stopPeerProcess(child: ChildProcess, counts: DoctorCounts): Promise<void> {
  child.send("stop");
  const counted = await peerMessage(child, z.strictObject({ type: z.literal("count"), count: z.number().int().nonnegative() }));
  assert.ok(counted.count >= 1);
  assert.ok(counts.passesWithPeerCommits >= 1, "no peer commit landed inside a doctor pass");
}

function heartbeatTracker() {
  const state: { heartbeats: number; resolve?: () => void } = { heartbeats: 0 };
  const first = new Promise<void>(resolve => { state.resolve = resolve; });
  return { state, first };
}

async function releaseClaimFixtures(world: ReturnType<typeof createWorkerDirectiveTestWorld>, timer: ReturnType<typeof setInterval> | undefined, child: ChildProcess | undefined) {
  if (timer !== undefined) clearInterval(timer);
  vi.restoreAllMocks();
  if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await world.cleanup();
}

function claimedWorker(h: Harness, runId: string) {
  const stored = h.authority.database.authority.runs.get(runId);
  assert.ok(stored);
  const workerId = stored.lifecycle.state === "claimed" || stored.lifecycle.state === "running"
    ? stored.lifecycle.workerId : stored.lifecycle.state;
  return { workerId, claimGeneration: stored.claimGeneration };
}

async function claimWhilePeerHeartbeats(mode: HeartbeatMode) {
  const world = createWorkerDirectiveTestWorld();
  let timer: ReturnType<typeof setInterval> | undefined;
  let child: ChildProcess | undefined;
  try {
    const otherProcess = mode === "process" || mode === "work";
    const h = await world.loopHarness(otherProcess ? { sharedMachine: true } : {});
    const a = h.authority;
    const runtimeConfig = selectRunRuntime(a.database.authority);
    const peers = claimPeers(h, runtimeConfig, mode === "twelve" ? 12 : 1);
    const target = enqueueEmitted(h, personLookupQueuedRun());
    const scope = PreflightAdmissionScopeSchema.parse({
      configSnapshotId: target.envelope.configSnapshotId, configFingerprint: target.envelope.configFingerprint,
      descriptorFingerprint: target.envelope.contractFingerprint, requestedCapabilities: ["executor.run"],
    });
    const doctor = storageDoctor(h);
    const counts: DoctorCounts = { observations: 0, passesWithPeerCommits: 0, reprepared: [] };
    const heartbeat = heartbeatTracker();
    const first = peers[0];
    assert.ok(first);
    const renew = () => {
      first.renew();
      heartbeat.state.heartbeats += 1;
      heartbeat.state.resolve?.();
    };
    if (otherProcess) {
      child = forkPeer(h);
      await startPeerProcess(h, child, first, mode);
    }
    const progress = { renewed: 0 };
    if (mode === "twelve") renewPeersDuringReadonlyReads(peers, progress);
    const admission = heartbeatAdmission({ h, mode, doctor, counts, renew });
    const request = { commandId: randomUUID(), workflow: personLookupDescriptor.id, workerId: h.deps.workerId, runtimeConfig };
    timer = mode === "interval" ? setInterval(renew, WORKER_HEARTBEAT_INTERVAL_MS) : undefined;
    const result = await claimWithPreflight({ candidateCurrent: () => true,
      signal: h.stop.signal, onObservationChanged: attempt => { counts.reprepared.push(attempt); },
      preflight: {
        admission, currentScope: () => scope, runScope: () => scope, workerScope: () => scope, descriptor: () => personLookupDescriptor,
        prepareSession: async () => { throw new Error("no session should prepare"); },
      },
      prepareRun: async () => { if (mode === "interval") await heartbeat.first; },
      claim: admit => h.deps.lifecycle.claimNext(request, admit),
    });
    if (child !== undefined) await stopPeerProcess(child, counts);
    const { workerId, claimGeneration } = claimedWorker(h, target.envelope.runId);
    const code = "code" in result ? result.code : "";
    console.log(`heartbeat-claim ${mode} observationChanges=${String(counts.reprepared.length)} doctorPasses=${String(counts.observations)} heartbeats=${String(heartbeat.state.heartbeats)} renewed=${String(progress.renewed)} result=${result.state} code=${code}`);
    assert.equal(counts.reprepared.length, 0);
    if (mode === "interval") assert.ok(heartbeat.state.heartbeats >= 1);
    if (mode === "twelve") assert.equal(progress.renewed, peers.length);
    assert.deepEqual(
      { state: result.state, workerId, claimGeneration },
      { state: "applied", workerId: h.deps.workerId, claimGeneration: 1 },
    );
  } finally {
    await releaseClaimFixtures(world, timer, child);
  }
}

it("applies a claim while the only concurrent writer is a peer heartbeat at the production interval", async () => {
  await claimWhilePeerHeartbeats("interval");
});

it("applies a claim when a peer heartbeat lands inside every storage-doctor pass", async () => {
  await claimWhilePeerHeartbeats("during");
});

it("applies a claim while another process renews a peer claim for the whole claim", async () => {
  await claimWhilePeerHeartbeats("process");
});

it("returns an unhealthy storage-doctor pass instead of a later overlap", async () => {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original run with the runner receiver.
  const run = AuthorityHealthPreflightRunner.prototype.run;
  let healthCalls = 0;
  vi.spyOn(AuthorityHealthPreflightRunner.prototype, "run").mockImplementation(async function unhealthyThenReal(
    this: AuthorityHealthPreflightRunner,
    ...args: Parameters<AuthorityHealthPreflightRunner["run"]>
  ) {
    healthCalls += 1;
    if (healthCalls === 1) {
      return PreflightObservationSchema.parse({
        check: "authority.health", state: "unhealthy", summary: "injected authority failure",
        impact: "authority mutations remain blocked",
      });
    }
    return run.apply(this, args);
  });
  await assert.rejects(claimWhilePeerHeartbeats("process"), (error: unknown) => {
    assert.equal(healthCalls, 1);
    assert.ok(error instanceof assert.AssertionError);
    assert.match(error.message, /no peer commit landed inside a doctor pass/);
    return true;
  });
});

it("applies a claim while twelve peer heartbeats land inside the doctor reads", async () => {
  await claimWhilePeerHeartbeats("twelve");
});

it("applies a claim while another process advances a peer run for the whole claim", async () => {
  await claimWhilePeerHeartbeats("work");
});
