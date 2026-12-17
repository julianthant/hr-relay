import assert from "node:assert/strict";
import { afterEach,describe,it } from "vitest";
import { derivePlannedInputFingerprint,StartPlanRecordSchema } from "../../../src/models/run/start-plan.js";
import { launchHarness } from "../../support/fixtures/run-launch-fixtures.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
async function setup() { const h = await launchHarness("supersede-active"); cleanup.push(h.dispose); return h; }
describe("start-specific supersede review is atomic", () => {
  it("unconsumed plans without review basis stay readable but require replanning", async () => {
    const h = await setup(); const wire = h.proposal(); const record = h.database.authority.startPlans.get(wire.startPlanId); assert.ok(record);
    const planned = record.planned.map(({ supersedeTargets: _targets, ...entry }) => entry);
    const old = StartPlanRecordSchema.parse({ ...record, startPlanId: h.planIds.uuid(), planned,
      inputFingerprint: derivePlannedInputFingerprint(planned, record.ingressSchemaHash, record.canonicalInputSchemaHash) });
    h.database.authority.startPlans.create(old);
    const result = h.kernel.execute(h.command({ ...wire, startPlanId: old.startPlanId, fingerprints: { ...wire.fingerprints, inputFingerprint: old.inputFingerprint } }));
    assert.ok(result.state === "rejected"); assert.equal(result.code, "replan-required"); assert.equal(h.queueRoots.length, 0);
  });

});


it("current start-plan readers reject the removed workers choice", async () => {
  const h = await setup(); const wire = h.proposal();
  const record = h.database.authority.startPlans.get(wire.startPlanId); assert.ok(record);
  assert.equal(StartPlanRecordSchema.safeParse(record).success, true);
  for (const workers of ["auto", 1, 8]) {
    assert.equal(StartPlanRecordSchema.safeParse({ ...record, workers }).success, false);
  }
});

it("requires exact raw ingress beside canonical input and on every refused entry", async () => {
  const h = await setup();
  const wire = h.proposal();
  const record = h.database.authority.startPlans.get(wire.startPlanId);
  assert.ok(record);
  const issuePaths = (plan: unknown) => StartPlanRecordSchema.safeParse(plan).error?.issues.map(issue => issue.path.join("."));
  const planned = record.planned.map(({ rawInput: _raw, ...entry }) => entry);
  assert.ok(issuePaths({ ...record, planned })?.includes("planned.0.rawInput"));
  const refusal = { entry: 1, code: "input-invalid", message: "Synthetic refusal" };
  assert.ok(issuePaths({ ...record, refused: [refusal] })?.includes("refused.0.rawInput"));
  const rawInput = { eid: " 10812345 " };
  const retained = StartPlanRecordSchema.parse({ ...record, refused: [{ ...refusal, rawInput }] });
  assert.deepEqual(retained.refused[0]?.rawInput, rawInput);
});
