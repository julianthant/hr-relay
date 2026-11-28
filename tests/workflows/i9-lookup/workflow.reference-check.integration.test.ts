import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { createI9Driver } from "../../../src/backend/systems/i9/driver/interpreter.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { fakeI9Page } from "../../support/helpers/browser/fake-i9-page.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { i9LookupModule } from "../../support/helpers/registered-workflows.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);

it("pauses a pre-hire lookup with a picked sheet and no Employee ID, then continues to the signer read", async () => {
  const { page, actions } = fakeI9Page({ rows: [] });
  const f = await world.fixture(i9LookupModule.descriptor, sessionFactoryHarness({ i9: () => createI9Driver(() => undefined, page) }));
  const pick = f.spreadsheet("Fall roster", "Hires", ["eid", "fullName"], [["10000001", "Person Example"]]);
  const run = f.start({ firstName: "Person", lastName: "Example" }, [pick]);
  const parked = await f.execute(run);
  assert.equal(parked.lifecycle.state, "parked-gate");
  const gate = GateDecisionWireSchema.parse(buildRunGate(f.gateDeps, run.envelope.runId, undefined, parked));
  assert.ok(gate.state === "open" && gate.decision !== undefined);
  assert.deepEqual(gate.decision.options.map(option => option.label), ["Continue anyway", "Cancel run"]);
  assert.match(gate.decision.context ?? "", /Employee ID is unavailable/u);
  assert.deepEqual(f.checkLines(run), ["Reference not checked: no Employee ID"]);
  assert.deepEqual(actions, []);
  assert.equal(f.continueAnyway(parked).state, "applied");
  const settled = await f.execute(run);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  assert.deepEqual(f.database.authority.runResults.get(run.envelope.runId)?.result.value, { i9Status: "not-found", signerName: "" });
});

it("compares Employee ID and legal name before the lookup when a verified ID is supplied", async () => {
  const { page } = fakeI9Page({ rows: [] });
  const f = await world.fixture(i9LookupModule.descriptor, sessionFactoryHarness({ i9: () => createI9Driver(() => undefined, page) }));
  const pick = f.spreadsheet("Fall roster", "Hires", ["eid", "fullName"], [["10000001", "Example, Person"]]);
  const run = f.start({ firstName: "Person", lastName: "Example", verifiedEid: "10000001" }, [pick]);
  const settled = await f.execute(run);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  assert.deepEqual(f.checkLines(run), ["Hires, row 2: Employee ID matches", "Hires, row 2: Legal name matches"]);
});
