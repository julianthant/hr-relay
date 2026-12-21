import { randomUUID } from "node:crypto";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { default as assert } from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { afterAll, it, vi } from "vitest";
import { blockedClaimCause, claimWithPreflight, preflightSessionFactory } from "../../../../src/backend/app/preflight/worker-admission.js";
import { OcrPublicationRefusedError } from "../../../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { FingerprintSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { PreflightAdmissionRefusal, PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";
import { PreflightRunnerTimeoutError } from "../../../../src/models/preflight/preflight.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { createDuoCredentialStore } from "../../../../src/backend/storage/configuration/duo-credential-store.js";
import { readDuoKeyReadiness } from "../../../../src/backend/storage/configuration/duo-signing.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { assertBlockedRefusal, createRuntimeAdmissionFixture } from "../../../support/helpers/backend/runtime-admission-fixture.js";

const { harness, dispose, close } = createRuntimeAdmissionFixture();
afterAll(close);
const signal = (): AbortSignal => new AbortController().signal;

it("leaves the selected run unclaimed when browser preparation refuses, then claims only after preparation completes", async () => {
try {
  const h = await harness(); await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
  assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
  const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
  const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
    workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
  const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
  const refused = new Error("synthetic browser profile still closing");
  await assert.rejects(claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
    claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async run => {
      assert.deepEqual(h.database.authority.runs.get(run.envelope.runId), original);
      assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
      throw refused;
    } }), error => error === refused);
  assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
  assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
  let preparations = 0;
  const claimed = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
    claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async run => {
      preparations++;
      assert.deepEqual(h.database.authority.runs.get(run.envelope.runId), original);
    } });
  assert.equal(preparations, 1); assert.equal(claimed.state, "applied");
} finally { await dispose(); }
});

it("returns a changed observation before browser preparation or claim once every bounded re-preparation changed", async () => {
  let changed = false, observations = 0, preparations = 0;
  const seen: number[] = [];
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run(context) {
        if (changed) { observations++; throw new PreflightObservationChangedError(); }
        return runner.run(context);
      },
    }));
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    changed = true;
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      onObservationChanged: attempt => { seen.push(attempt); },
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_OBSERVATION_CHANGED", runId: original.envelope.runId });
    assert.equal(observations, 4); assert.equal(preparations, 0); assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
    assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
  } finally { await dispose(); }
});

it("names only the timed-out check before browser preparation or claim", async () => {
  let armed = false, observations = 0, preparations = 0;
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run(context) {
        if (armed) {
          observations++;
          throw new Error("Private detector context", { cause: new PreflightRunnerTimeoutError(runner.check, context.timeoutMs) });
        }
        return runner.run(context);
      },
    }));
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    armed = true;
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_TIMEOUT", summary: "authority.health", runId: original.envelope.runId });
    assert.equal(observations, 1); assert.equal(preparations, 0);
    assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
    assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
  } finally { await dispose(); }
});

it("claims after three changed observations when the fourth preparation succeeds", async () => {
  let armed = false, observations = 0, preparations = 0;
  const seen: number[] = [];
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run(context) {
        if (armed) { observations++; if (observations <= 3) throw new PreflightObservationChangedError(); }
        return runner.run(context);
      },
    }));
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    armed = true;
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      onObservationChanged: attempt => { seen.push(attempt); },
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.equal(result.state, "applied"); assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(observations, 4); assert.equal(preparations, 1);
    assert.equal(h.database.authority.runs.get(original.envelope.runId)?.claimGeneration, 1);
  } finally { await dispose(); }
});

async function twoQueuedRuns() {
  const h = await harness(); const ingress = { ...h.ingress, submissions: [{ emplId: "10873698" }, { emplId: "10000002" }] };
  await h.plans.prepare?.(ingress, signal()); const plan = h.plans.plan(ingress);
  assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
  assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 2);
  const workers = [1, 2].map(poolIndex => testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
    workflow: plan.workflowId, poolIndex, browserSystems: ["ucpath", "crm"] }).workerId);
  const claim = (workerId: (typeof workers)[number]) => (admit: (run: RunRecord) => void) => h.lifecycle.claimNext({ commandId: randomUUID(),
    workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) }, admit);
  const candidateCurrent = (run: RunRecord) => h.database.authority.runs.get(run.envelope.runId)?.version === run.version;
  const strictPrepare = (run: RunRecord) => {
    if (h.database.authority.runs.get(run.envelope.runId)?.claimGeneration !== run.claimGeneration) throw new OcrPublicationRefusedError();
  };
  return { h, workers, claim, candidateCurrent, strictPrepare };
}

it("re-selects the next queued run when another worker claims the candidate during its preparation", async () => {
  try {
    const { h, workers, claim, candidateCurrent, strictPrepare } = await twoQueuedRuns();
    const prepared: string[] = [];
    let raced: string | undefined;
    const result = await claimWithPreflight({ preflight: h.preflight, signal: signal(), candidateCurrent, claim: claim(workers[0]),
      prepareRun: async run => {
        prepared.push(run.envelope.runId);
        if (raced === undefined) {
          const other = await claimWithPreflight({ preflight: h.preflight, signal: signal(), candidateCurrent, claim: claim(workers[1]), prepareRun: async () => undefined });
          assert.ok(other.state === "applied" && "run" in other);
          raced = other.run.envelope.runId;
          assert.equal(raced, run.envelope.runId);
        }
        strictPrepare(run);
      } });
    assert.ok(result.state === "applied" && "run" in result, JSON.stringify(result));
    assert.equal(prepared.length, 2);
    assert.notEqual(result.run.envelope.runId, raced);
    assert.equal(result.run.envelope.runId, prepared[1]);
    assert.equal(result.run.claimGeneration, 1);
  } finally { await dispose(); }
});

it("still rejects a preparation failure while its candidate is unchanged", async () => {
  try {
    const { h, workers, claim, candidateCurrent } = await twoQueuedRuns();
    const failure = new Error("synthetic preparation failure");
    await assert.rejects(claimWithPreflight({ preflight: h.preflight, signal: signal(), candidateCurrent, claim: claim(workers[0]),
      prepareRun: async () => { throw failure; } }), error => error === failure);
  } finally { await dispose(); }
});

it("ends exhausted lost claim races as an idle re-poll, not a refusal", async () => {
  try {
    const { h, workers, claim } = await twoQueuedRuns();
    let preparations = 0;
    const result = await claimWithPreflight({ preflight: h.preflight, signal: signal(), candidateCurrent: () => false, claim: claim(workers[0]),
      prepareRun: async () => { preparations++; throw new OcrPublicationRefusedError(); } });
    assert.deepEqual(result, { state: "refused", refusal: { reason: "none-eligible" } });
    assert.equal(preparations, 4);
    assert.equal(h.database.authority.runs.listByWorkflow(h.ingress.workflowId).every(run => run.lifecycle.state === "queued"), true);
  } finally { await dispose(); }
});

it("returns a refusal for a paused selected run and claims nothing", async () => {
  try {
    const h = await harness(); await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const paused = h.lifecycle.pause({ commandId: randomUUID(), runId: original.envelope.runId, expectedVersion: original.version });
    assert.ok(paused.state === "applied");
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      prepareRun: async () => { throw new Error("paused selection must not prepare"); },
      claim: admit => { admit(paused.run); throw new Error("paused selection must not claim"); } });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_OBSERVATION_CHANGED", runId: original.envelope.runId });
    const stored = h.database.authority.runs.get(original.envelope.runId); assert.ok(stored);
    assert.equal(stored.claimGeneration, 0); assert.equal(stored.lifecycle.state, "queued");
  } finally { await dispose(); }
});

it("returns a blocked refusal when preparation cannot verify readiness", async () => {
  let armed = false, preparations = 0;
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run(context) {
        if (armed) throw new Error("detector could not verify");
        return runner.run(context);
      },
    }));
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    armed = true;
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", runId: original.envelope.runId, reason: "unavailable" });
    assert.equal(preparations, 0);
    assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
    assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
  } finally { await dispose(); }
});

async function queuedClaim(h: Awaited<ReturnType<typeof harness>>) {
  await h.plans.prepare?.(h.ingress, signal());
  const plan = h.plans.plan(h.ingress);
  assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
  const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0];
  assert.ok(original);
  const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
    workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
  return { original, request: { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) } };
}

it("refuses the claim as blocked when the protected store stays unreadable and reports only its cause code", async () => {
  let preparations = 0;
  const events: unknown[] = [];
  const fault = Object.assign(new Error("protected store unreadable at /private/state"), { code: "EACCES" });
  try {
    const h = await harness();
    const { original, request } = await queuedClaim(h);
    h.failProtectedReads(fault);
    const scope = { kind: "worker" as const, workerId: request.workerId };
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: signal(),
      onPreparationRefused: blockedClaimCause({ emit: (event, eventScope) => { events.push({ event, eventScope }); } }, scope),
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", runId: original.envelope.runId, reason: "unavailable" });
    assert.equal(preparations, 0);
    assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
    assert.equal(h.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.deepEqual(events[0], { eventScope: scope, event: { category: "worker", phase: "failed", correlationId: correlationOf(events[0]),
      area: "worker-runtime", code: "EACCES", reason: "operation-refused" } });
    assert.doesNotMatch(JSON.stringify(events), /\/private|protected store unreadable|\.ts/u);
  } finally { await dispose(); }
});

function writerLockPath(admission: RuntimeAdmission): string {
  const context = admission.readInstallationContext();
  assert.ok(context);
  return join(context.locator.stateRoot, "machine", "credential-keys", `.${admission.profileBinding.profileId}.writer.lock`);
}

function readAcrossPeerDuoCheck<T>(admission: RuntimeAdmission, read: () => T): T {
  const lock = writerLockPath(admission), list = fs.readdirSync, peer = createDuoCredentialStore(admission);
  let started = false, heldListing: ReturnType<typeof list> | undefined;
  vi.spyOn(fs, "readdirSync").mockImplementation((...args: Parameters<typeof list>) => {
    if (String(args[0]) !== dirname(lock)) return list(...args);
    if (started) {
      const entries = list(...args);
      if (fs.existsSync(lock)) heldListing = entries;
      return entries;
    }
    started = true;
    assert.equal(readDuoKeyReadiness(peer), "ready");
    assert.ok(heldListing, "the peer's Duo readiness check takes the credential writer lock");
    assert.equal(fs.existsSync(lock), false);
    return heldListing;
  });
  syncBuiltinESMExports();
  try { return read(); }
  finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
}

it("claims the run when a peer's Duo readiness check releases the credential lock during the protected read", async () => {
  const refusals: unknown[] = [], events: unknown[] = [];
  let contended = false, preparations = 0;
  try {
    const h = await harness();
    const { original, request } = await queuedClaim(h);
    const store = boundProfileCredentials(h.admission);
    h.readProtectedWith(() => {
      if (contended) return store.read();
      contended = true;
      try { return readAcrossPeerDuoCheck(h.admission, () => store.read()); }
      catch (error) {
        refusals.push(error instanceof Error && "code" in error ? error.code : error);
        throw error;
      }
    });
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.freshPreflight(), signal: signal(),
      onPreparationRefused: blockedClaimCause({ emit: event => { events.push(event); } }, undefined),
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => { preparations++; } });
    assert.deepEqual(refusals, ["CREDENTIAL_BUSY"]);
    assert.equal(result.state, "applied", JSON.stringify(result));
    assert.deepEqual(events, []);
    assert.equal(preparations, 1);
    assert.equal(h.database.authority.runs.get(original.envelope.runId)?.lifecycle.state, "claimed");
  } finally { await dispose(); }
});

it("refuses the claim as blocked when the credential lock never settles", async () => {
  const codes: unknown[] = [];
  try {
    const h = await harness();
    const { original, request } = await queuedClaim(h);
    const store = boundProfileCredentials(h.admission), lock = writerLockPath(h.admission);
    h.readProtectedWith(() => store.read());
    fs.writeFileSync(lock, "", { mode: 0o600 });
    const result = await claimWithPreflight({ candidateCurrent: () => true, preflight: h.freshPreflight(), signal: signal(),
      onPreparationRefused: blockedClaimCause({ emit: event => {
        assert.ok(typeof event === "object" && event !== null && "code" in event);
        codes.push(event.code);
      } }, undefined),
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: unexpectedPreparation }).finally(() => { fs.rmSync(lock); });
    assert.deepEqual(result, { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", runId: original.envelope.runId, reason: "unavailable" });
    assert.deepEqual(codes, ["CREDENTIAL_BUSY"]);
    assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original);
  } finally { await dispose(); }
});

async function unexpectedPreparation(): Promise<never> { throw new Error("a refused claim prepares no run"); }

function correlationOf(entry: unknown): unknown {
  assert.ok(typeof entry === "object" && entry !== null && "event" in entry);
  const { event } = entry;
  assert.ok(typeof event === "object" && event !== null && "correlationId" in event);
  assert.match(String(event.correlationId), /^[0-9a-f-]{36}$/u);
  return event.correlationId;
}

it("reports none eligible when another actor takes the selected run while detectors fail to verify readiness", async () => {
  let armed = false, takeRun: () => void = () => undefined;
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "authority.health" ? runner : {
      ...runner, async run(context) {
        if (armed) { takeRun(); throw new Error("detector could not verify"); }
        return runner.run(context);
      },
    }));
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    takeRun = () => { assert.ok(h.lifecycle.pause({ commandId: randomUUID(), runId: original.envelope.runId, expectedVersion: original.version }).state === "applied"); };
    armed = true;
    const result = await claimWithPreflight({ candidateCurrent: run => h.database.authority.runs.get(run.envelope.runId)?.version === run.version,
      preflight: h.preflight, signal: signal(), claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async () => undefined });
    assert.deepEqual(result, { state: "refused", refusal: { reason: "none-eligible" } });
  } finally { await dispose(); }
});

for (const change of ["selection", "version", "cancel", "abort"] as const) it(`rechecks ${change} changes made during async browser preparation before claiming`, async () => {
  let release: () => void = () => undefined, completed: Promise<unknown> | undefined;
  try {
    const h = await harness(), ingress = { ...h.ingress, priority: "bulk" as const, submissions: [{ emplId: "10873698" }, { emplId: "10000002" }] };
    await h.plans.prepare?.(ingress, signal()); const plan = h.plans.plan(ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const queued = h.database.authority.runs.listByWorkflow(plan.workflowId); assert.equal(queued.length, 2);
    const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
      workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const request = { commandId: randomUUID(), workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
    let entered: () => void = () => undefined;
    const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const prepared: { runId: string; version: number }[] = [], controller = new AbortController();
    const operation = claimWithPreflight({ candidateCurrent: () => true, preflight: h.preflight, signal: controller.signal,
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async run => {
        prepared.push({ runId: run.envelope.runId, version: run.version });
        if (prepared.length === 1) { entered(); await held; }
      } });
    const result = operation.then(value => ({ value }), (error: unknown) => ({ error })); completed = result;
    await started;
    const first = h.database.authority.runs.get(prepared[0].runId); assert.ok(first);
    assert.equal(first.lifecycle.state, "queued"); assert.equal(first.claimGeneration, 0);
    if (change === "abort") controller.abort(new Error("operator stopped during profile preparation"));
    else if (change === "cancel") assert.equal(h.lifecycle.transition({ commandId: randomUUID(), runId: first.envelope.runId,
      expectedVersion: first.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() } }).state, "applied");
    else {
      const selected = change === "version" ? first : queued.find(run => run.envelope.runId !== first.envelope.runId); assert.ok(selected);
      assert.equal(h.database.authority.runs.bumpPriority({ runId: selected.envelope.runId, expectedVersion: selected.version,
        now: h.clock.now().toISOString() }).state, "applied");
    }
    release();
    const settled = await result;
    if (change === "abort") { assert.ok("error" in settled); assert.equal(settled.error, controller.signal.reason); }
    else {
      assert.ok("value" in settled); assert.equal(settled.value.state, "applied");
      assert.ok(settled.value.state === "applied");
      const claimed = settled.value.run;
      if (change === "version") {
        assert.equal(claimed.envelope.runId, first.envelope.runId); assert.equal(prepared.length, 2);
        assert.equal(prepared[1].version, first.version + 1);
      } else {
        assert.notEqual(claimed.envelope.runId, first.envelope.runId);
        assert.equal(h.database.authority.runs.get(first.envelope.runId)?.claimGeneration, 0);
        assert.equal(prepared.at(-1)?.runId, claimed.envelope.runId);
      }
    }
  } finally { release(); await completed; await dispose(); }
});

it("claim checks the selected retained run before writing; browser gate refuses a new fault before open", async () => {
try {

  const h = await harness(); await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
  assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
  const original = h.database.authority.runs.listByWorkflow(plan.workflowId)[0]; assert.ok(original);
  h.clock.advanceWall(60_000); h.clock.advanceMonotonic(60_000); h.faults.add("endpoint.ucpath.prod");
  const { workerId } = testAdmittedWorker(h.database, h.clock, { path: join(h.stateRoot, "state.db"),
    workflow: plan.workflowId, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
  const request = { commandId: "ffffffff-ffff-4fff-8fff-ffffffffffff", workflow: plan.workflowId, workerId, runtimeConfig: selectRunRuntime(h.database.authority) };
  const generation = h.database.getMeta().authorityGeneration;
  assertBlockedRefusal(await claimWithPreflight({ candidateCurrent: () => true, prepareRun: async () => undefined, preflight: h.preflight, signal: signal(), claim: admit => h.lifecycle.claimNext(request, admit) }), original.envelope.runId);
  assert.deepEqual(h.database.authority.runs.get(original.envelope.runId), original); assert.equal(h.database.getMeta().authorityGeneration, generation);
  h.faults.clear();
  await h.preflight.admission.prepare(h.preflight.runScope(original.envelope, original.input.parsed.value), signal());
  const claimed = await claimWithPreflight({ candidateCurrent: () => true, prepareRun: async () => undefined, preflight: h.preflight, signal: signal(), claim: admit => h.lifecycle.claimNext(request, admit) }); assert.equal(claimed.state, "applied");
  let opens = 0;
  const factory = preflightSessionFactory({ probeProfile: async () => undefined, open: async () => {
    opens += 1;
    throw new Error("counted browser effect");
  } }, h.preflight, h.preflight.runScope(original.envelope, original.input.parsed.value));
  const open = { workerId, workflowId: personLookupDescriptor.id,
    system: "ucpath" as const, instance: "prod", configFingerprint: original.envelope.configFingerprint, acceptDownloads: false, exclusive: false, signal: signal(),
    duoCeremony: {} as Parameters<typeof factory.open>[0]["duoCeremony"] };
  await assert.rejects(factory.open(open), /counted browser effect/); assert.equal(opens, 1);
  h.faults.add("endpoint.ucpath.prod"); await assert.rejects(factory.open(open), PreflightAdmissionRefusal); assert.equal(opens, 1);
  const stale = RunRecordSchema.parse({ ...original, envelope: { ...original.envelope, contractFingerprint: "f".repeat(64) } });
  assert.throws(() => h.preflight.runScope(stale.envelope, stale.input.parsed.value), PreflightAdmissionRefusal);

} finally {
await dispose();
}
});

it("session readiness checks only its admitted system and freshly refuses every required prerequisite", async () => {
  try {
    const h = await harness();
    const scope = h.preflight.currentScope(personLookupDescriptor.id);
    let opens = 0;
    const reachedBrowser = new Error("session prerequisites passed");
    const factory = preflightSessionFactory({ probeProfile: async () => undefined, open: async () => { opens += 1; throw reachedBrowser; } }, h.preflight, scope);
    const open = {
      workerId: WorkerIdSchema.parse("person-lookup-worker-1"), workflowId: personLookupDescriptor.id,
      system: "crm" as const, instance: "prod", configFingerprint: scope.configFingerprint,
      acceptDownloads: false, exclusive: false, signal: signal(),
      duoCeremony: {} as Parameters<typeof factory.open>[0]["duoCeremony"],
    };
    h.faults.add("endpoint.ucpath.prod");
    await assert.rejects(factory.open(open), error => error === reachedBrowser);
    assert.equal(opens, 1);
    assert.deepEqual(new Set(h.probes), new Set(["browser.assets", "browser.duo-key", "secrets.ucpath-sso", "endpoint.crm.prod"]));
    for (const check of ["browser.assets", "browser.duo-key", "secrets.ucpath-sso", "endpoint.crm.prod"]) {
      h.faults.add(check);
      await assert.rejects(factory.open(open), error => error instanceof PreflightAdmissionRefusal && error.reason === "blocked" && error.message.includes(check));
      assert.equal(opens, 1);
      h.faults.delete(check);
    }
    const probes = h.probes.length;
    for (const wrong of [
      { ...open, instance: "test" }, { ...open, system: "kuali" as const },
      { ...open, configFingerprint: FingerprintSchema.parse("f".repeat(64)) },
    ]) await assert.rejects(factory.open(wrong), error => error instanceof PreflightAdmissionRefusal && error.reason === "scope-mismatch");
    assert.equal(h.probes.length, probes);
    assert.equal(opens, 1);
    await assert.rejects(h.preflight.prepareSession(scope, "kuali", signal()), error => error instanceof PreflightAdmissionRefusal && error.reason === "scope-mismatch");
    await assert.rejects(h.preflight.prepareSession({ ...scope, configFingerprint: FingerprintSchema.parse("f".repeat(64)) }, "crm", signal()), PreflightAdmissionRefusal);
    assert.equal(h.probes.length, probes);
  } finally { await dispose(); }
});

for (const fault of ["missing", "duplicate", "throw", "protected-revision"] as const) {
  it(`session readiness refuses ${fault} before browser effects`, async () => {
    try {
      const failure = new Error("controlled detector failure");
      let revise: () => void = () => undefined;
      const h = await harness(runners => {
        if (fault === "missing") return runners.filter(runner => runner.check !== "browser.assets");
        if (fault === "duplicate") return [...runners, ...runners.filter(runner => runner.check === "browser.assets")];
        return runners.map(runner => runner.check !== "endpoint.crm.prod" ? runner : { ...runner, async run(context) {
          if (fault === "throw") throw failure;
          const result = await runner.run(context);
          revise();
          return result;
        } });
      });
      revise = () => { h.changeProtected(); };
      let opens = 0;
      const scope = h.preflight.currentScope(personLookupDescriptor.id);
      const factory = preflightSessionFactory({ probeProfile: async () => undefined, open: async () => { opens += 1; throw new Error("browser effect"); } }, h.preflight, scope);
      await assert.rejects(factory.open({
        workerId: WorkerIdSchema.parse("person-lookup-worker-1"), workflowId: personLookupDescriptor.id,
        system: "crm", instance: "prod", configFingerprint: scope.configFingerprint,
        acceptDownloads: false, exclusive: false, signal: signal(),
        duoCeremony: {} as Parameters<typeof factory.open>[0]["duoCeremony"],
      }), error => error instanceof PreflightAdmissionRefusal
        && error.reason === (fault === "protected-revision" ? "stale" : "unavailable")
        && (fault !== "throw" || error.cause === failure));
      assert.equal(opens, 0);
      if (fault === "missing" || fault === "duplicate") assert.equal(h.probes.length, 0);
    } finally { await dispose(); }
  });
}

it("refuses a profile probe before calling the adapter when its system is unhealthy", async () => {
  try {
    const h = await harness();
    const scope = h.preflight.currentScope(personLookupDescriptor.id);
    const probeProfile = vi.fn(async () => undefined);
    const open = vi.fn(async () => { throw new Error("unexpected browser open"); });
    const factory = preflightSessionFactory({ probeProfile, open }, h.preflight, scope);

    h.faults.add("endpoint.crm.prod");
    await assert.rejects(factory.probeProfile({
      workerId: WorkerIdSchema.parse("person-lookup-worker-1"),
      system: "crm", instance: "prod", signal: signal(),
    }), error => error instanceof PreflightAdmissionRefusal
      && error.reason === "blocked" && error.message.includes("endpoint.crm.prod"));
    assert.equal(probeProfile.mock.calls.length, 0);
    assert.equal(open.mock.calls.length, 0);
  } finally { await dispose(); }
});

it("calls the profile probe adapter once its requested system passes admission", async () => {
  const endpointReached = Promise.withResolvers<void>();
  const releaseEndpoint = Promise.withResolvers<void>();
  let pending: Promise<void> | undefined;
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "endpoint.crm.prod" ? runner : {
      ...runner,
      async run(context) {
        endpointReached.resolve();
        await releaseEndpoint.promise;
        return runner.run(context);
      },
    }));
    h.faults.add("endpoint.ucpath.prod");
    const scope = h.preflight.currentScope(personLookupDescriptor.id);
    const probeProfile = vi.fn(async () => undefined);
    const open = vi.fn(async () => { throw new Error("unexpected browser open"); });
    const factory = preflightSessionFactory({ probeProfile, open }, h.preflight, scope);
    const request = {
      workerId: WorkerIdSchema.parse("person-lookup-worker-1"),
      system: "crm" as const, instance: "prod", signal: signal(),
    };

    pending = factory.probeProfile(request);
    assert.equal(await Promise.race([
      endpointReached.promise.then(() => "checking"),
      pending.then(() => "finished"),
    ]), "checking");
    assert.equal(probeProfile.mock.calls.length, 0);
    assert.equal(open.mock.calls.length, 0);

    releaseEndpoint.resolve();
    await pending;
    assert.deepEqual(probeProfile.mock.calls, [[request]]);
    assert.equal(open.mock.calls.length, 0);
    assert.deepEqual(new Set(h.probes), new Set(["browser.assets", "browser.duo-key", "secrets.ucpath-sso", "endpoint.crm.prod"]));
  } finally {
    releaseEndpoint.resolve();
    await Promise.allSettled([pending]);
    await dispose();
  }
});
