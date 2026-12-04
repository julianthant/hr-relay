import { afterAll } from "vitest";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import { RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const {executorHarness, enqueueAndClaim, SIGNAL, cleanup } = createRunExecutorTestWorld(profiles.create);

afterEach(cleanup);


describe("worker terminal service boundary", () => {
  it("honours an admitted cancellation before the next non-fenced operation", async () => {
    const h = await executorHarness();
    const { database, clock } = h.authority;
    const claimed = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
    assert.equal(testRunService(database, clock).transition({
      commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", runId: RUN_ID,
      expectedVersion: claimed.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() },
    }).state, "applied");
    const outcome = await executeClaimedRun(h.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "abandoned");
    const settled = database.authority.runs.get(RUN_ID);
    assert.ok(settled?.lifecycle.state === "terminal");
    assert.equal(settled.lifecycle.outcome, "cancelled");
    assert.equal(h.sessions.opens("ucpath"), 0);
    assert.equal(h.emitter.events().filter((event) => event.t === "span.ended" && event.kind === "run"
      && event.outcome === "cancelled").length, 1);
  });

  for (const failure of ["refusal", "outer-rollback"] as const) {
    it(`never publishes run end after terminal ${failure}`, async () => {
      const h = await executorHarness();
      const { database, clock } = h.authority;
      const claimed = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
      const lifecycle = h.deps.lifecycle;
      const deps: RunExecutorDependencies = { ...h.deps, lifecycle: { ...lifecycle,
        terminalize: (...args) => database.withAuthorityTransaction(() => {
          if (failure === "refusal") return { state: "refused", refusal: { reason: "lost" } };
          const result = lifecycle.terminalize(...args);
          assert.equal(result.state, "applied");
          assert.equal(h.emitter.events().filter((event) => event.t === "span.ended" && event.kind === "run").length, 1, "state and event coexist inside the uncommitted transaction");
          throw new Error("outer terminal rollback");
        }),
      } };
      if (failure === "refusal") assert.equal((await executeClaimedRun(deps, { ...claimed, signal: SIGNAL })).state, "abandoned");
      else await assert.rejects(executeClaimedRun(deps, { ...claimed, signal: SIGNAL }), /outer terminal rollback/);
      assert.equal(database.authority.runs.get(RUN_ID)?.lifecycle.state, "running");
      assert.equal(database.authority.runResults.get(RUN_ID), undefined);
      assert.equal(database.authority.runs.get(RUN_ID)?.completion, undefined);
      assert.deepEqual(database.authority.failures.listByRun(RUN_ID), []);
      assert.equal(h.emitter.events().filter((event) => event.t === "span.ended" && event.kind === "run").length, 0);
    });
  }

  for (const afterLoss of ["failing-read", "pending-stop"] as const) {
    it(`abandons on the owner check's lost refusal before any cancellation reread: ${afterLoss}`, async () => {
      const h = await executorHarness();
      const { database, clock } = h.authority;
      const claimed = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
      const lifecycleBefore = database.authority.runs.get(RUN_ID)?.lifecycle.state;
      let lost = false;
      let terminalizeCalls = 0;
      const runs = database.authority.runs;
      const authority = { ...database.authority, runs: { ...runs, get: (runId: string) => {
        if (lost && afterLoss === "failing-read") throw new Error("run read after owner loss");
        return runs.get(runId);
      } } };
      const deps: RunExecutorDependencies = { ...h.deps,
        authority: new Proxy(h.deps.authority, { get: (target, key) => {
          if (key === "authority") return authority;
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) as unknown : value;
        } }),
        lifecycle: { ...h.deps.lifecycle,
          workerTransition: () => {
            if (afterLoss === "pending-stop") {
              const current = runs.get(RUN_ID);
              assert.ok(current);
              assert.equal(runs.requestCancellation({ runId: RUN_ID, expectedVersion: current.version, now: clock.now().toISOString() }).state, "applied");
            }
            lost = true;
            return { state: "refused", refusal: { reason: "lost" } };
          },
          terminalize: (...args) => { terminalizeCalls += 1; return h.deps.lifecycle.terminalize(...args); },
        } };
      const outcome = await executeClaimedRun(deps, { ...claimed, signal: SIGNAL });
      assert.equal(outcome.state, "abandoned");
      assert.equal(outcome.state === "abandoned" ? outcome.reason : undefined, "run lifecycle lost");
      assert.equal(terminalizeCalls, 0, "a pending Stop starts no settlement after owner loss");
      assert.equal(runs.get(RUN_ID)?.lifecycle.state, lifecycleBefore);
    });
  }

  it.each(["stale-version", "replacement-claim"] as const)("rereads after terminal admission only for a stale version (%s)", async race => {
    const h = await executorHarness();
    const { database, clock } = h.authority;
    const claimed = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
    const runs = database.authority.runs;
    let admissionFinished = false;
    let terminalizeCalls = 0;
    let readsAfterAdmission = 0;
    const authority = { ...database.authority, runs: { ...runs, get: (runId: string) => {
      if (admissionFinished) {
        readsAfterAdmission += 1;
        if (race === "replacement-claim") throw new Error("run read after terminal admission lost the claim");
      }
      return runs.get(runId);
    } } };
    const deps: RunExecutorDependencies = { ...h.deps,
      authority: new Proxy(database, { get: (target, key) => {
        if (key === "authority") return authority;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      } }),
      lifecycle: { ...h.deps.lifecycle, terminalize: (...args) => {
        terminalizeCalls += 1;
        if (terminalizeCalls === 1) {
          const current = runs.get(RUN_ID);
          assert.ok(current);
          const now = clock.now().toISOString();
          if (race === "stale-version") {
            assert.equal(runs.requestCancellation({ runId: RUN_ID, expectedVersion: current.version, now }).state, "applied");
          } else {
            assert.equal(runs.requeue({ runId: RUN_ID, expectedVersion: current.version, claim: claimed.claim, cause: "recovery", now }).state, "applied");
            const replacement = runs.claimNext({ workflow: current.envelope.workflow, workerId: claimed.claim.workerId, now });
            assert.ok(replacement.state === "claimed" && replacement.run.claimGeneration > claimed.claim.claimGeneration);
          }
        }
        try { return h.deps.lifecycle.terminalize(...args); }
        finally { admissionFinished = true; }
      } },
    };
    const outcome = await executeClaimedRun(deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "abandoned");
    const settled = runs.get(RUN_ID);
    if (race === "replacement-claim") {
      assert.equal(outcome.reason, "run lifecycle lost");
      assert.equal(terminalizeCalls, 1);
      assert.equal(readsAfterAdmission, 0);
      assert.equal(settled?.lifecycle.state, "claimed");
      assert.equal(settled?.completion, undefined);
      return;
    }
    assert.equal(terminalizeCalls, 2, "the stale admission is followed by the Stop settlement");
    assert.ok(readsAfterAdmission > 0);
    assert.ok(settled?.lifecycle.state === "terminal");
    assert.equal(settled.lifecycle.outcome, "cancelled");
  });
});
