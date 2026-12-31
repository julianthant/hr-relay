import { afterAll } from "vitest";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { PersonLookupResultSchema } from "../../../../src/models/workflows/person-lookup/result.js";
import { nodeIdOfTaskSpanPath } from "../../../../src/backend/runs/lifecycle/support.js";
import { projectRunTimeline } from "../../../../src/workflow-kit/workflow-definition.js";
import { RUN_ID, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { healthyCrmDriver, healthyUcpathDriver, personLookupQueuedRun, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const {executorHarness, enqueueAndClaim, SIGNAL, cleanup } = createRunExecutorTestWorld(profiles.create);

afterEach(cleanup);

describe("person-lookup full walk", () => {

  it.each(["complete", "fail"] as const)("holds later checklist steps until an earlier task can %s", async completion => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sessions = sessionFactoryHarness({
      ucpath: () => {
        const driver = healthyUcpathDriver();
        return { ...driver, async searchPersonOrg(...args: Parameters<typeof driver.searchPersonOrg>) {
          entered.resolve();
          await release.promise;
          if (completion === "fail") throw new Error("synthetic search failure");
          return driver.searchPersonOrg(...args);
        } };
      },
      crm: () => healthyCrmDriver(),
    });
    const { authority: { database, clock }, deps, emitter } = await executorHarness({ sessions });
    const claimed = enqueueAndClaim(database, personLookupQueuedRun({ includeCrmDates: true }), clock.now().toISOString());
    const execution = executeClaimedRun(deps, { ...claimed, signal: SIGNAL });
    const taskStarts = () => emitter.events().flatMap(event => event.t === "span.started"
      ? [nodeIdOfTaskSpanPath(event.spanPath)] : []).filter(id => id !== undefined);
    const checklist = projectRunTimeline(deps.descriptor);
    const firstStep = checklist[0]?.nodes.map(({ id }) => id) ?? [];
    const allowed = firstStep.slice(0, firstStep.indexOf("searching") + 1);
    try {
      const first = await Promise.race([entered.promise.then(() => "searching"), execution.then(outcome => outcome.state)]);
      assert.equal(first, "searching");
      assert.ok(taskStarts().includes("searching"));
      assert.ok(taskStarts().every(id => allowed.includes(id)));
      assert.equal(sessions.opens("crm"), 0);
    } finally {
      release.resolve();
      await execution;
    }
    const outcome = await execution;
    if (completion === "fail") {
      assert.equal(outcome.state, "failed");
      assert.ok(taskStarts().every(id => allowed.includes(id)));
      assert.equal(sessions.opens("crm"), 0);
      return;
    }
    assert.equal(outcome.state, "done");
    const starts = taskStarts();
    const declared = checklist.flatMap(step => step.nodes.map(({ id }) => id));
    assert.deepEqual(starts, declared.filter(id => starts.includes(id)));
    assert.ok(starts.includes("crm-dates"));
    const facts = database.authority.runStateFacts.list(RUN_ID);
    assert.ok(facts.some(({ fact }) => fact.kind === "step-finished" && fact.outcome === "skipped"
      && fact.notRunReason === "condition-false" && nodeIdOfTaskSpanPath(fact.execution) === "matching"));
  });

  it("includes crm-dates when the operator asked for it", async () => {
    const harness = await executorHarness();
    const { database, clock } = harness.authority;
    const claimed = enqueueAndClaim(
      database,
      personLookupQueuedRun({ includeCrmDates: true }),
      clock.now().toISOString(),
    );

    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "done");

    const result = database.authority.runResults.get(RUN_ID);
    assert.ok(result);
    const crmDates = result.dependencies.find((dependency) => dependency.nodeId === "crm-dates");
    assert.ok(crmDates?.state === "resolved");
    const value = PersonLookupResultSchema.parse(result.result.value);
    assert.equal(value.crmDates.state, "included");
    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run);
    assert.ok(database.authority.runCheckpoints.latest(WORKFLOW_ID, run.envelope.itemId, "crm-dates"));
  });
});
