import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { stepProofModuleOf } from "../../../src/backend/app/registries/step-proof-modules.js";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { type RunRecord } from "../../../src/models/run/record.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const proof = stepProofModuleOf("separations-reference-check");
assert.ok(proof);
const { descriptor } = proof;
const INPUT = { emplId: "10000001", employeeName: "Lee, Jordan" };
const ROW_ONLY_NAME = "Zebedee Quillfeather";
const START_GATE = "reference-field-review-start";
const APPROVAL_GATE = "reference-field-review-approval";
const nodes = descriptorRuntimeNodes(separationsDescriptor);
const node = (id: string) => { const found = nodes.find(candidate => String(candidate.id) === id); assert.ok(found, id); return found; };
function upstreamOf(id: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const visit = (next: string) => { for (const dependency of node(next).dependsOn.map(String)) if (!seen.has(dependency)) { seen.add(dependency); visit(dependency); } };
  visit(id);
  return seen;
}

async function fixture() {
  const f = await world.fixture(descriptor, sessionFactoryHarness({}));
  const holding = () => f.spreadsheet("Separations roster", "People", ["eid", "fullName"], [["10000009", "Blair Example"], [INPUT.emplId, "Jordan Lee"]]);
  const missing = () => f.spreadsheet("Badge list", "Issued", ["eid"], [["10000009"]]);
  const renamed = () => f.spreadsheet("Separations roster", "People", ["fullName", "eid"], [[ROW_ONLY_NAME, INPUT.emplId]]);
  const card = (run: RunRecord) => {
    const parked = f.current(run);
    const gate = GateDecisionWireSchema.parse(buildRunGate(f.gateDeps, parked.envelope.runId, undefined, parked));
    assert.ok(gate.state === "open" && gate.decision !== undefined);
    return gate.decision;
  };
  return { ...f, holding, missing, renamed, card };
}

describe("Separations reference spreadsheet check", () => {
  it("checks the document as it resolves and makes every write wait for the generated reference gate", () => {
    const keys = separationsDescriptor.timeline.map(step => step.key);
    assert.ok(keys.indexOf("reference-check") < keys.indexOf("identity-check"));
    assert.ok(upstreamOf("reference-fields-approval").has("approval"));
    const review = node(APPROVAL_GATE);
    assert.ok(review.kind === "gate" && review.resolvedBy === "operator");
    assert.deepEqual(review.when, { kind: "is-present", of: { from: "node", nodeId: "reference-fields-approval", path: "review" } });
    for (const write of nodes.filter(candidate => candidate.kind === "transaction")) {
      assert.ok(upstreamOf(String(write.id)).has(APPROVAL_GATE), `${String(write.id)} waits for the reference review`);
    }
    assert.equal(upstreamOf(APPROVAL_GATE).has("clear-pending"), false, "the review comes before the first write");
  });

  it("skips the check with no spreadsheet picked and asks nothing", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, []));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.nodeSpans(run, "reference-fields-start"), [["skipped", "condition-false"]]);
    assert.deepEqual(f.nodeSpans(run, START_GATE), [["skipped", "condition-false"]]);
    assert.deepEqual(f.checkLines(run), []);
  });

  it("separations/reference-check — goes on without asking when the picked spreadsheet holds the person", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, [f.holding()]));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(run), ["People, row 3: Employee ID matches", "People, row 3: Legal name matches"]);
    assert.deepEqual(f.nodeSpans(run, START_GATE), [["skipped", "condition-false"]]);
  });

  it("separations-reference-check/reference-check — logs an absent row and continues", async () => {
    const f = await fixture(), done = await f.execute(f.start(INPUT, [f.missing()]));
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(done), ["Not in Issued"]);
  });

  it("stops with the same card when the name differs, with the row value visible only in review, and Cancel run ends it", async () => {
    const f = await fixture(), started = f.start(INPUT, [f.renamed()]);
    assert.equal((await f.execute(started)).lifecycle.state, "parked-gate");
    const decision = f.card(started);
    assert.equal(decision.type, "review-before-write");
    assert.deepEqual(decision.options.map(option => [option.id, option.label, option.send.via]), [["continue", "Continue anyway", "gate-arm"], ["cancel-run", "Cancel run", "row-action"]]);
    const { title, spreadsheetDifferences } = decision;
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Legal name differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Separations roster › People, row 2", rows: [{ label: "Legal name", run: "Lee, Jordan", spreadsheet: ROW_ONLY_NAME }] }] },
    );
    assert.equal(JSON.stringify(f.events(started)).includes(ROW_ONLY_NAME), false);
    assert.equal(f.cancel(started).state, "applied");
    const cancelled = f.current(started);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  });

  it("keeps the standalone proof's dry-run capability unchanged", async () => {
    const f = await fixture();
    assert.throws(() => f.start(INPUT, [f.missing()], true), /dry-run-unsupported/u);
  });
});

