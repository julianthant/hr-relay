import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { ELECTION_FIELDS, ELECTION_ROSTER_ID } from "../../../src/models/workflows/kronos-pay-rule/election.js";
import { PayRuleResultSchema } from "../../../src/models/workflows/kronos-pay-rule/result.js";
import { RunTerminalEvidenceResultSchema } from "../../../src/models/run/result-record.js";
import { PayRuleReadSchema, PEOPLE_DISPLAYED_EID, type PayRuleTarget } from "../../../src/models/ui/new-kronos-pay-rule.js";
import { NewKronosTimecardDriverSchema } from "../../../src/models/ui/new-kronos-timecard.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { kronosPayRuleWorkflow } from "../../../src/workflows/kronos-pay-rule/workflow.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const { descriptor } = compileWorkflow(kronosPayRuleWorkflow);
const input = { emplId: "10000001" };
const before = { code: "SX-8-CT-30", effectiveDate: "2025-07-01" };
const saved = { code: "SX-8-OT-30", effectiveDate: "2026-07-01" };

type Outcome = "change" | "already-set" | "wrong-person" | "conflict" | "lost" | "absent" | "unverified";

function people(outcome: Outcome, events: string[]) {
  let clicked = false;
  let reads = 0;
  return NewKronosTimecardDriverSchema.parse({
    system: "new-kronos",
    searchEmployee: async () => assert.fail("unexpected timecard search"),
    readSeparationTimecard: async () => assert.fail("unexpected timecard read"),
    read: async (id: string) => {
      assert.equal(id, PEOPLE_DISPLAYED_EID);
      events.push("identity");
      return outcome === "wrong-person" ? "10000002" : input.emplId;
    },
    readPayRules: async (target: PayRuleTarget) => {
      events.push("probe");
      reads++;
      assert.equal(target.emplId, input.emplId);
      const confirmed = outcome === "already-set" || (clicked && outcome !== "absent" && !(outcome === "unverified" && reads >= 3));
      const rows = outcome === "conflict" ? [{ ...saved, code: "SX-8-CT-30" }] : confirmed ? [before, saved] : [before];
      return PayRuleReadSchema.parse({ ...input, observedAt: "2026-08-01T12:00:00.000Z", rows });
    },
    stagePayRule: async (target: PayRuleTarget) => {
      assert.deepEqual(target, { ...input, currentPayRule: before.code, newPayRule: saved.code, effectiveDate: saved.effectiveDate });
      events.push("prepare");
      return target;
    },
    savePayRule: async (target: PayRuleTarget, mutation: unknown) => {
      assertMintedMutationCapability(mutation);
      assert.equal(target.newPayRule, saved.code);
      assert.equal(clicked, false);
      clicked = true;
      events.push("save");
      if (outcome === "lost") throw new Error("lost after dispatch");
    },
  });
}

async function fixture(outcome: Outcome = "change", election = "CASH") {
  const events: string[] = [];
  const driver = people(outcome, events);
  const sessions = sessionFactoryHarness({ "new-kronos": () => driver });
  const f = await world.fixture(descriptor, sessions);
  const sheet = f.spreadsheet("Elections", "Represented", ELECTION_FIELDS, [
    [input.emplId, "Example, Alex", "SX", before.code, "CT", election, ""],
  ]);
  const run = async (dryRun = false) => {
    const started = f.start(input, [{ ...sheet, typeId: ELECTION_ROSTER_ID }], dryRun);
    const settled = await f.execute(started);
    const { runId } = started.envelope;
    const authority = f.database.authority;
    return { runId, lifecycle: settled.lifecycle.state, failures: authority.failures.listByRun(runId).map(failure => failure.summary),
      result: authority.runResults.get(runId)?.result.value, intents: authority.writeIntents.listByRun(runId).map(intent => intent.status) };
  };
  return { events, run, database: f.database, sessions };
}

it.each(["NONE", "CACH"])("kronos-pay-rule/election skips %s before any Kronos operation", async election => {
  const f = await fixture("change", election);
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.equal(PayRuleResultSchema.parse(result.result).state, "skipped");
  assert.deepEqual(f.events, []);
  assert.deepEqual(result.intents, []);
});

it("kronos-pay-rule/transaction previews the staged date and code without crossing the write fence", async () => {
  const f = await fixture();
  const result = await f.run(true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(f.events, ["probe", "prepare", "identity"]);
  assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(result.runId),
    { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
});

it("kronos-pay-rule/transaction saves once and requires two fresh readbacks", async () => {
  const f = await fixture();
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.deepEqual(f.events, ["probe", "prepare", "identity", "save", "probe", "probe"]);
  assert.deepEqual(result.intents, ["committed"]);
  const value = PayRuleResultSchema.parse(result.result);
  assert.equal(value.state, "updated");
  assert.equal(value.receipt?.payRule, saved.code);
  const replay = await f.run();
  assert.deepEqual(replay.failures, []);
  assert.equal(f.events.filter(event => event === "save").length, 1);
});

it("kronos-pay-rule/already-set reuses a single matching entry without a second save", async () => {
  const f = await fixture("already-set");
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.equal(PayRuleResultSchema.parse(result.result).state, "already-set");
  assert.deepEqual(f.events, ["probe"]);
  assert.deepEqual(result.intents, []);
  const intent = f.database.authority.writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
  assert.equal(intent?.status, "observed-present");
});

it.each(["conflict", "wrong-person"] as const)("kronos-pay-rule/transaction refuses %s before the fence", async outcome => {
  const f = await fixture(outcome);
  const result = await f.run();
  assert.ok(result.failures.length);
  assert.ok(!f.events.includes("save"));
  assert.deepEqual(result.intents, []);
  assert.equal(RunTerminalEvidenceResultSchema.parse(result.result).kind, "failed-evidence");
  assert.equal(PayRuleResultSchema.safeParse(result.result).success, false);
});

it.each(["lost", "absent", "unverified"] as const)("kronos-pay-rule/uncertain parks a %s save without retry", async outcome => {
  const f = await fixture(outcome);
  const result = await f.run();
  assert.equal(result.lifecycle, "parked-write");
  assert.deepEqual(result.intents, ["parked"]);
  assert.equal(result.result, undefined);
  await assert.rejects(f.run(), /active-run-exists/u);
  assert.equal(f.events.filter(event => event === "save").length, 1);
});
