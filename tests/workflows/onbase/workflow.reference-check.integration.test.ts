import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { ONBASE_EXAMPLE_INPUT } from "../../../src/models/systems/onbase/import-document.js";
import { onbaseFilingParent, syntheticOnbaseFilingInput } from "../../support/fixtures/onbase-filing-parent.js";
import { filingChild } from "../../support/helpers/backend/onbase-execution-world.js";
import { onbaseFilingFixture } from "../../support/helpers/backend/onbase-filing-fixture.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { onbaseModule } from "../../support/helpers/registered-workflows.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);

it("pauses before preparing the import when the selected sheet lacks the Employee ID, then continues", async () => {
  const filing = await onbaseFilingFixture(1);
  const open = filing.session(() => f.clock);
  let sourceOpens = 0;
  const parent = onbaseFilingParent.descriptor;
  const resolve = (id: string) => [parent, onbaseModule.descriptor].find(descriptor => descriptor.id === id);
  const f = await world.fixture(parent, sessionFactoryHarness({ onbase: open }), resolve, {
    ...filing.artifacts,
    open: async () => { sourceOpens++; return filing.artifacts.open(); },
  });
  const pick = f.spreadsheet("Fall roster", "Hires", ["eid", "fullName"], [["10000001", "Person Example"]]);
  const input = syntheticOnbaseFilingInput({ ...ONBASE_EXAMPLE_INPUT, document: filing.document });
  const home = f.start(input, [pick], true, { selectedStepKeys: ["onbase-filing"] });
  await f.execute(home);
  const run = filingChild(f, home);
  const parked = f.current(run);
  assert.equal(parked.envelope.dryRun, true);
  assert.equal(parked.lifecycle.state, "parked-gate");
  const gate = GateDecisionWireSchema.parse(buildRunGate(f.gateDeps, run.envelope.runId, undefined, parked));
  assert.ok(gate.state === "open" && gate.decision !== undefined);
  assert.deepEqual(gate.decision.options.map(option => option.label), ["Continue anyway", "Cancel run"]);
  assert.match(gate.decision.context ?? "", /Not in Hires/u);
  assert.deepEqual(f.checkLines(run), ["Not in Hires"]);
  assert.equal(sourceOpens, 0);
  assert.equal(filing.pages.length, 0);
  assert.equal(f.continueAnyway(parked).state, "applied");
  await f.execute(home);
  const settled = f.current(run);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  assert.equal(filing.pages.length > 0, true);
  assert.equal(filing.imports(), 0);
  assert.deepEqual(filing.saved(), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});
