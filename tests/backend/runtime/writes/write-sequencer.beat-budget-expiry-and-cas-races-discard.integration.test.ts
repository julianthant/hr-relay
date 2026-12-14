import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { z } from "zod";
import { StagedPageDiscardedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { WriteSafetyAuthorityError } from "../../../../src/rules/write-safety/write-safety.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";

const {harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();

afterEach(cleanup);

describe("beat ④ — budget expiry and CAS races discard the staged page", () => {
  it("discards on an elapsed probe→fence budget and never clicks", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.onPrepare = () => h.clock.advanceMonotonic(30_001);
    await assert.rejects(
      h.execute(contextFor(run, claim)),
      (error: unknown) => error instanceof StagedPageDiscardedError && /probe-to-fence budget/.test(error.message),
    );
    assert.equal(intentByKey(h.database), undefined);
    assert.ok(!h.world.events.some((event) => event.startsWith("commit-click")));
    assert.deepEqual(h.sessions.closeReasons(), ["poisoned"]);
    assert.deepEqual(h.world.events.slice(0, 2), ["probe", "prepare"]);
    assert.equal(h.world.lastCapability, undefined);
  });
});

it("binds the permanent input before opening the probe", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = contextFor(run, claim);
  const commit = { ...context.node.commit, bind: () => {
    assert.deepEqual(h.world.events, []);
    throw new Error("commit binding refused");
  } };
  await assert.rejects(h.execute({ ...context, node: { ...context.node, commit } }), /commit binding refused/u);
  assert.deepEqual(h.world.events, []);
  assert.equal(intentByKey(h.database), undefined);
});

it("does not replay the transaction on a preflight exception with retry metadata", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = contextFor(run, claim);
  const retryBeforeFence = { attempts: 2, backoffMs: 0, retryOn: "transient" } as const;
  h.world.probeResults.push(new Error("probe unavailable"), absentProbeEvidence(WRITE_FIXTURE_NOW));
  await assert.rejects(h.execute({ ...context, node: { ...context.node, retryBeforeFence } }));
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(intentByKey(h.database), undefined);
});

it("refuses an unclassified probe point before prepare", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.recordUndeclaredProbeField = true;
  await assert.rejects(h.execute(contextFor(run, claim)), error =>
    error instanceof WriteSafetyAuthorityError
      && /refusing to fence or click/u.test(error.message)
      && error.cause instanceof z.ZodError
      && /no declared evidence classification.*undeclaredProbeField/u.test(error.cause.message));
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(intentByKey(h.database), undefined);
});

it("records the declared pre-click page fact in the commit observations", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitRecordsBeforeClick = true;
  await h.execute(contextFor(run, claim));
  const fields: string[] = h.emitter.events().flatMap(event => event.t === "data.observed" ? event.points.map(point => point.field) : []);
  assert.ok(fields.includes("preClickPageState"));
  assert.ok(fields.indexOf("preClickPageState") < fields.indexOf("transactionId"));
});

it("invokes the budget hook inside prepare and before subject observation", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  const seen: string[][] = [];
  h.world.onPrepare = () => seen.push([...h.world.events]);
  await h.execute(contextFor(run, claim));
  assert.deepEqual(seen, [["probe", "prepare"]]);
});
