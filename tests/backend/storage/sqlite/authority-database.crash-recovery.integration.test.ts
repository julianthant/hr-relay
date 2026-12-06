import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";
import { LATER } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";

const { cleanup, openDatabase, prepareRunning, claimedWorkerId } = createAuthorityAccountingTestWorld();
const profiles: Awaited<ReturnType<typeof createBoundProfileFixture>>[] = [];

afterEach(async () => {
  cleanup();
  for (const profile of profiles.splice(0)) await profile.close();
});

async function runningWorld() {
  const profile = await createBoundProfileFixture();
  profiles.push(profile);
  const database = await openDatabase(profile.path);
  const run = prepareRunning(database);
  const request = { commandId: randomUUID(), runId: RUN_ID, expectedVersion: run.version,
    claim: { workerId: claimedWorkerId(run), claimGeneration: 1 }, now: LATER };
  return { database, lock: profile.lifetime, run, request };
}

describe("crash recovery of a claimed run", () => {
  it.each([
    ["a stale version", { expectedVersion: 1 }],
    ["another worker's claim", { claim: { workerId: "worker-never-claimed", claimGeneration: 1 } }],
    ["a later claim generation", { claimGeneration: 2 }],
  ] as const)("refuses %s and leaves the run as it was", async (_name, change) => {
    const { database, lock, run, request } = await runningWorld();
    const changed = "claimGeneration" in change ? { ...request, claim: { ...request.claim, ...change } } : { ...request, ...change };
    assert.throws(() => database.runLifecycle.recoverCrashedRun(changed, lock), /crash-recovery-claim-changed/u);
    assert.deepEqual(database.authority.runs.get(RUN_ID), run);
    assert.deepEqual(database.authority.failures.listByRun(RUN_ID), []);
  });

  it("requires the runtime lifetime lock", async () => {
    const { database, run, request } = await runningWorld();
    assert.throws(() => database.runLifecycle.recoverCrashedRun(request, {} as never), /crash-recovery-lock-required/u);
    assert.deepEqual(database.authority.runs.get(RUN_ID), run);
  });

  it("settles a run without writes as a failed terminal with its failure and result", async () => {
    const { database, lock, run, request } = await runningWorld();
    const terminal = database.runLifecycle.recoverCrashedRun(request, lock);
    assert.equal(terminal.version, run.version + 1);
    assert.equal(terminal.lifecycle.state, "terminal");
    assert.equal(terminal.lifecycle.state === "terminal" ? terminal.lifecycle.outcome : undefined, "failed");
    assert.deepEqual(database.authority.runs.get(RUN_ID), terminal);
    const failures = database.authority.failures.listByRun(RUN_ID);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.code, "RUN_INTERRUPTED_BY_CRASH");
    assert.equal(failures[0]?.writeState, "not-attempted");
    assert.equal(terminal.lifecycle.state === "terminal" ? terminal.lifecycle.failureId : undefined, failures[0]?.failureId);
    assert.equal(database.authority.runResults.get(RUN_ID)?.runId, RUN_ID);
    assert.throws(() => database.runLifecycle.recoverCrashedRun(request, lock), /crash-recovery-claim-changed/u);
  });
});
