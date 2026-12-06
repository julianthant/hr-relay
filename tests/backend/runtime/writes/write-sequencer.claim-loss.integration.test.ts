import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { isOwnerLost, lifecycleCommandId, RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { WorkerControlRefusal } from "../../../../src/models/run/worker-control.js";
import { boundProfileAdmission } from "../../../support/helpers/admission-fixture.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { UUID_6 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

// Reads fall through to the frozen base; only the named members are replaced.
const overlay = <T extends object>(base: T, members: Readonly<Record<string, unknown>>): T =>
  Object.create(base, Object.fromEntries(Object.entries(members).map(([key, value]) => [key, { value }]))) as T;

const { harness, claimRunning, contextFor, intentByKey, attemptingIntentFixture, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

/** Runs each matching native statement, then fails it, as a rollback or release that did its work but reported a fault. */
function faultNative(matches: (sql: string) => boolean, fault: Error, during?: () => void): void {
  const exec: unknown = Reflect.get(DatabaseSync.prototype, "exec");
  assert.ok(typeof exec === "function");
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    Reflect.apply(exec, this, [sql]);
    if (!matches(sql)) return;
    during?.();
    throw fault;
  });
}

/** Reads the closure the profile admission holds, checks it, then proves it so the fixture's lifetime can close. */
async function proveHeldClosure(path: string, check: (closure: AuthoritySourceClosureUnprovedError) => void): Promise<void> {
  let held: unknown;
  try { boundProfileAdmission(path).browserRegistry.assertBrowserRegistryCustody(); } catch (error) { held = error; }
  if (!(held instanceof AuthoritySourceClosureUnprovedError)) throw new Error("the faulted unwinding was not held in custody");
  check(held);
  const recovery = createBrowserSourceRecovery();
  recovery.retain(held);
  await recovery.prove(async () => undefined);
}

describe("write fence claim admission", () => {
  for (const operation of ["fenceAttempt", "refenceRetryable"] as const) {
    for (const violation of ["released", "wrong-worker", "stale-generation", "claimed", "cancelled"] as const) {
      it(`${operation} refuses ${violation} without changing write authority`, async () => {
        const h = await harness();
        const { run, claim } = claimRunning(h.database, h.clock);
        const original = attemptingIntentFixture(run.envelope.runId);
        let fence = original;
        if (operation === "refenceRetryable") {
          assert.equal(h.database.authority.writeIntents.fenceAttempt({ ...original, claim }).state, "fenced");
          h.database.authority.writeIntents.settleRetryable({ writeIntentId: original.intent.writeIntentId,
            generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
            settlement: { state: "operator-confirmed-absent", writeIntentId: original.intent.writeIntentId,
              generation: 1, operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW } });
          const bindingProof = { ...original.intent.bindingProof, proofId: UUID_6 };
          const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
          fence = { intent: { ...original.intent, generation: 2, version: 3, bindingProof, bindingProofDigest },
            attempt: { ...original.attempt, generation: 2, bindingProof, bindingProofDigest } };
        }
        let presentedClaim = claim;
        if (violation === "wrong-worker") presentedClaim = { ...claim, workerId: "write-fixture-worker-2" };
        if (violation === "stale-generation") presentedClaim = { ...claim, claimGeneration: claim.claimGeneration + 1 };
        if (violation === "released") {
          assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: run.version,
            claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
        }
        if (violation === "claimed") {
          assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: run.version,
            claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
          const member = h.database.authority.workerSlots.get(claim.workerId); assert.ok(member);
          const reclaimed = h.database.authority.runs.claimNext({ workflow: run.envelope.workflow,
            workerId: claim.workerId, now: WRITE_FIXTURE_NOW });
          assert.equal(reclaimed.state, "claimed");
          if (reclaimed.state !== "claimed") throw new Error("fixture reclaim failed");
          presentedClaim = { ...claim, claimGeneration: reclaimed.run.claimGeneration };
        }
        if (violation === "cancelled") {
          assert.equal(h.database.authority.runs.requestCancellation({ runId: run.envelope.runId,
            expectedVersion: run.version, now: WRITE_FIXTURE_NOW }).state, "applied");
        }
        const generationBefore = h.database.getMeta().authorityGeneration;
        const before = JSON.stringify({ intent: intentByKey(h.database),
          attempts: h.database.authority.writeAttempts.listByIntent(original.intent.writeIntentId) });
        const result = operation === "fenceAttempt"
          ? h.database.authority.writeIntents.fenceAttempt({ ...fence, claim: presentedClaim })
          : h.database.authority.writeIntents.refenceRetryable({ ...fence, claim: presentedClaim, expectedVersion: 2 });
        assert.equal(result.state, "refused");
        if (result.state !== "refused") throw new Error("write fence unexpectedly admitted");
        assert.equal(result.refusal.reason, violation === "claimed" || violation === "cancelled" ? "invalid-state" : "lost");
        assert.equal(h.database.getMeta().authorityGeneration, generationBefore);
        assert.equal(JSON.stringify({ intent: intentByKey(h.database),
          attempts: h.database.authority.writeAttempts.listByIntent(original.intent.writeIntentId) }), before);
      });
    }
  }
  for (const operation of ["fenceAttempt", "refenceRetryable"] as const) {
    it(`${operation} unwinds a lost owner at its own savepoint when release faults`, async () => {
      const h = await harness();
      const { run, claim } = claimRunning(h.database, h.clock);
      const original = attemptingIntentFixture(run.envelope.runId);
      let fence = original;
      if (operation === "refenceRetryable") {
        assert.equal(h.database.authority.writeIntents.fenceAttempt({ ...original, claim }).state, "fenced");
        h.database.authority.writeIntents.settleRetryable({ writeIntentId: original.intent.writeIntentId,
          generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
          settlement: { state: "operator-confirmed-absent", writeIntentId: original.intent.writeIntentId,
            generation: 1, operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW } });
        const bindingProof = { ...original.intent.bindingProof, proofId: UUID_6 };
        const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
        fence = { intent: { ...original.intent, generation: 2, version: 3, bindingProof, bindingProofDigest },
          attempt: { ...original.attempt, generation: 2, bindingProof, bindingProofDigest } };
      }
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: current.version,
        claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
      const before = JSON.stringify({ intent: intentByKey(h.database),
        attempts: h.database.authority.writeAttempts.listByIntent(original.intent.writeIntentId) });
      const releaseFault = new Error("injected savepoint release fault");
      faultNative(sql => sql.startsWith("RELEASE SAVEPOINT"), releaseFault);
      let result: unknown;
      const unwind = new Error("the caller unwinds on the returned refusal");
      try {
        // The sequencer fences inside its own transaction, so the fence runs on a savepoint; it then unwinds on the refusal.
        assert.throws(() => h.database.withAuthorityTransaction(({ writeIntents }) => {
          result = operation === "fenceAttempt"
            ? writeIntents.fenceAttempt({ ...fence, claim })
            : writeIntents.refenceRetryable({ ...fence, claim, expectedVersion: 2 });
          throw unwind;
        }), (error: unknown) => error === unwind);
      } finally { vi.restoreAllMocks(); }
      assert.deepEqual(result, { state: "refused", refusal: { reason: "lost" } });
      assert.equal(JSON.stringify({ intent: intentByKey(h.database),
        attempts: h.database.authority.writeAttempts.listByIntent(original.intent.writeIntentId) }), before);
      await proveHeldClosure(h.authorityPath, closure => {
        const lost: unknown = closure.errors[0];
        assert.ok(lost instanceof WorkerControlRefusal && lost.message === "worker-execution-lost");
        assert.equal(closure.errors[1], releaseFault);
      });
    });
  }

  it("keeps a worker transition's owner refusal through a slow faulted rollback, with no slow-operation event", async () => {
    const slowOperations: string[] = [];
    const h = await harness({ slowOperation: operation => { slowOperations.push(operation.name); } });
    const { run, claim } = claimRunning(h.database, h.clock);
    // The storage owner check's own refusal; the service and its transaction are the production code.
    const ownerCheck = new WorkerControlRefusal("worker-execution-lost");
    const database = new Proxy(h.database, { get: (target, key) => {
      if (key === "assertCurrentExecution") return () => { throw ownerCheck; };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    } });
    const rollbackFault = new Error("injected rollback fault");
    faultNative(sql => sql === "ROLLBACK", rollbackFault, () => { h.clock.advanceMonotonic(51); });
    let caught: unknown;
    try {
      testRunService(database, h.clock).workerTransition({ runId: run.envelope.runId, claim, lifecycle: run.lifecycle,
        commandId: lifecycleCommandId("executor-transition", { runId: run.envelope.runId, generation: claim.claimGeneration, version: run.version }) });
    } catch (error) { caught = error; } finally { vi.restoreAllMocks(); }
    assert.ok(caught instanceof RunLifecycleRefusedError && isOwnerLost(caught) && caught.cause === ownerCheck);
    assert.deepEqual(slowOperations, [], "no slow-operation event after owner loss");
    await proveHeldClosure(h.authorityPath, closure => {
      assert.equal(closure.errors[0], caught);
      assert.equal(closure.errors[1], rollbackFault);
    });
  });

  it("keeps the owner check's refusal through a slow faulted read-snapshot rollback, with no slow-operation event", async () => {
    const slowOperations: string[] = [];
    const h = await harness({ slowOperation: operation => { slowOperations.push(operation.name); } });
    const { run, claim } = claimRunning(h.database, h.clock);
    assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: run.version,
      claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
    const rollbackFault = new Error("injected rollback fault");
    faultNative(sql => sql === "ROLLBACK", rollbackFault, () => { h.clock.advanceMonotonic(51); });
    let caught: unknown;
    try { h.database.assertCurrentExecution({ runId: run.envelope.runId, claim }); }
    catch (error) { caught = error; } finally { vi.restoreAllMocks(); }
    assert.ok(caught instanceof WorkerControlRefusal && caught.message === "worker-execution-lost");
    assert.deepEqual(slowOperations, [], "no slow-operation event after owner loss");
    await proveHeldClosure(h.authorityPath, closure => {
      assert.equal(closure.errors[0], caught);
      assert.equal(closure.errors[1], rollbackFault);
    });
  });

  it("refuses a released claim before creating an intent or clicking", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.onPrepare = () => {
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
        expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
    };

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => error instanceof RunLifecycleRefusedError
      && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost");
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
  });

  it("keeps the fence's lost refusal when the claim is released during the diagnostic flush", async () => {
    let release: (() => void) | undefined;
    const h = await harness({ flushDiagnostics: async () => { release?.(); release = undefined; } });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    release = () => {
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
        expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
    };

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => error instanceof RunLifecycleRefusedError
      && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost");
    assert.equal(release, undefined);
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
  });

  it.each([false, true])("unwinds a slow real fence denial with its lost refusal (outer rollback fault=%s)", async faultRollback => {
    const slowOperations: string[] = [];
    const rollbackFault = new Error("injected outer fence rollback fault");
    let release: (() => void) | undefined;
    let slowFence = (): void => undefined;
    const h = await harness({
      flushDiagnostics: async () => { release?.(); release = undefined; },
      slowOperation: operation => { slowOperations.push(operation.name); },
      authority: database => {
        const withAuthorityTransaction: typeof database.withAuthorityTransaction = work => database.withAuthorityTransaction(repositories =>
          work(overlay(repositories, { writeIntents: overlay(repositories.writeIntents, {
            fenceAttempt: (fence: Parameters<typeof repositories.writeIntents.fenceAttempt>[0]) => {
              slowFence();
              return repositories.writeIntents.fenceAttempt(fence);
            },
          }) })));
        return new Proxy(database, { get: (target, key) => {
          if (key === "withAuthorityTransaction") return withAuthorityTransaction;
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) as unknown : value;
        } });
      },
    });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    release = () => {
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
        expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
      if (faultRollback) faultNative(sql => sql === "ROLLBACK", rollbackFault);
    };
    // Over the slow-operation threshold, so a transaction that committed past the denial would report itself.
    slowFence = () => { h.clock.advanceMonotonic(51); };

    let caught: unknown;
    try {
      await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => {
        caught = error;
        return error instanceof RunLifecycleRefusedError && !(error instanceof AggregateError) && isOwnerLost(error);
      });
    } finally { vi.restoreAllMocks(); }
    if (faultRollback) await proveHeldClosure(h.authorityPath, closure => {
      assert.equal(closure.errors[0], caught);
      assert.equal(closure.errors[1], rollbackFault);
    });
    assert.equal(release, undefined);
    assert.deepEqual(slowOperations, [], "the denied fence transaction unwinds without a slow-operation event");
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
  });

  it("keeps the owner check's lost refusal when the claim is released before a probe fact write", async () => {
    let release: (() => void) | undefined;
    const h = await harness({ authority: database => {
      const facts = database.authority.runStateFacts;
      const authority = { ...database.authority, runStateFacts: { ...facts,
        step: (...args: Parameters<typeof facts.step>) => { release?.(); release = undefined; facts.step(...args); } } };
      return new Proxy(database, { get: (target, key) => {
        if (key === "authority") return authority;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      } });
    } });
    const { run, claim } = claimRunning(h.database, h.clock);
    release = () => {
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
        expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
    };

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => error instanceof RunLifecycleRefusedError
      && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost");
    assert.equal(release, undefined);
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
  });

  for (const dryRun of [false, true]) {
    it(`leaves a ${dryRun ? "dry-run" : "real"} prepare lease with the owner refusal and only cleanup after the claim is lost`, async () => {
      const leaseEnds: string[] = [];
      const h = await harness({ onLeaseEndCapture: outcome => leaseEnds.push(outcome) });
      const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun }));
      h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      h.world.onPrepare = () => {
        h.world.onPrepare = undefined;
        const current = h.database.authority.runs.get(run.envelope.runId);
        assert.ok(current);
        assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
          expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
      };
      let closeAttempts = 0;
      const closeFault = new Error("synthetic poison-close failure");
      Object.defineProperty(h.world, "closeThrows", { configurable: true, get: () => { closeAttempts += 1; return closeFault; } });

      const context = contextFor(run, claim, undefined, dryRun);
      try {
        await assert.rejects(dryRun ? h.executeDryRun(context) : h.execute(context), (error: unknown) =>
          error instanceof RunLifecycleRefusedError && !(error instanceof AggregateError)
          && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost");
      } finally {
        Object.defineProperty(h.world, "closeThrows", { configurable: true, value: undefined, writable: true });
      }
      assert.ok(closeAttempts > 0, "the poisoned lease still runs its required close");
      assert.deepEqual(leaseEnds, [], "no failed-lease screenshot after owner loss");
      assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
      assert.equal(intentByKey(h.database), undefined);
    });
  }

  it("returns the fence's own lost refusal without a budget check, closing fact or run reread when those would also fail", async () => {
    const fenceRefusal = { state: "refused", refusal: { reason: "lost" } } as const;
    const secondary: string[] = [];
    let fenced = false;
    let expireProbeBudget = (): void => undefined;
    const h = await harness({ authority: database => {
      const authority = overlay(database.authority, {
        runs: overlay(database.authority.runs, { get: (runId: string) => {
          if (fenced) secondary.push("run-reread");
          return database.authority.runs.get(runId);
        } }),
        runStateFacts: overlay(database.authority.runStateFacts, { step: (...args: Parameters<typeof database.authority.runStateFacts.step>) => {
          const [, , fact] = args;
          if (fact.kind === "step-finished" && fact.execution.includes("/commit")) {
            secondary.push("closing-fact");
            throw new Error("synthetic closing-fact failure");
          }
          database.authority.runStateFacts.step(...args);
        } }),
      });
      const withAuthorityTransaction: typeof database.withAuthorityTransaction = work => database.withAuthorityTransaction(repositories =>
        work(overlay(repositories, { writeIntents: overlay(repositories.writeIntents, {
          fenceAttempt: () => { fenced = true; expireProbeBudget(); return fenceRefusal; },
        }) })));
      return new Proxy(database, { get: (target, key) => {
        if (key === "authority") return authority;
        if (key === "withAuthorityTransaction") return withAuthorityTransaction;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      } });
    } });
    // Past the probe-to-fence budget, so a budget check after the fence would replace the refusal.
    expireProbeBudget = () => { h.clock.advanceMonotonic(60_000); };
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => error instanceof RunLifecycleRefusedError
      && !(error instanceof AggregateError) && error.outcome === fenceRefusal);
    assert.equal(fenced, true);
    assert.deepEqual(secondary, [], "no run reread or closing fact after the fence reported owner loss");
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
  });

  it("propagates an unrelated step-fact failure unchanged when the claim is gone by the time it fails", async () => {
    const unrelated = new Error("synthetic step-fact failure");
    let release: (() => void) | undefined;
    const h = await harness({ authority: database => {
      const authority = { ...database.authority, runStateFacts: { ...database.authority.runStateFacts,
        step: () => { release?.(); release = undefined; throw unrelated; } } };
      return new Proxy(database, { get: (target, key) => {
        if (key === "authority") return authority;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      } });
    } });
    const { run, claim } = claimRunning(h.database, h.clock);
    release = () => {
      const current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(h.database.authority.runs.requeue({ runId: run.envelope.runId,
        expectedVersion: current.version, claim, cause: "recovery", now: WRITE_FIXTURE_NOW }).state, "applied");
    };

    // The probe wraps its step failure; the sequencer must hand that failure over as-is.
    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => error instanceof Error
      && !(error instanceof RunLifecycleRefusedError) && error.cause === unrelated);
    assert.equal(release, undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "queued");
  });
});
