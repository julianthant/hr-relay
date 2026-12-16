import assert from "node:assert/strict";
import { describe,it } from "vitest";
import {
StepOmissionsSchema, orderOnlyOmission, stepOmissionPlaceholderFacts,
planStepOmissions,
stepOmissionCascade,
stepOmissionFactsSchema,
type StepOmissionGraphView,
type StepOmissionSpec,
} from "../../../src/models/workflow/step-omission.js";


const READING: StepOmissionSpec = {
  step: "reading",
  form: { fields: [{ key: "value", label: "Value", kind: "text" }] },
  produces: { fold: ({ facts }) => ({ folded: facts.value }) },
  skips: ["read"],
};
const WRITING: StepOmissionSpec = {
  step: "writing",
  form: { fields: [{ key: "transactionNumber", label: "Transaction number", kind: "text" }] },
  produces: { receipt: ({ facts }) => ({ transactionNumber: facts.transactionNumber }) },
  skips: ["write"],
  skipsGatesAndTransactions: true,
};

function graph(overrides: Partial<StepOmissionGraphView> = {}): StepOmissionGraphView {
  return {
    nodes: [
      { id: "read", kind: "task", dependsOn: [] },
      { id: "fold", kind: "task", dependsOn: ["read"] },
      { id: "gate", kind: "gate", dependsOn: ["fold"] },
      { id: "approve", kind: "task", dependsOn: ["fold", "gate"] },
      { id: "write", kind: "transaction", dependsOn: ["approve"] },
      { id: "receipt", kind: "task", dependsOn: ["write"] },
    ],
    timeline: [
      { key: "reading", nodes: [{ id: "read" }, { id: "fold" }] },
      { key: "deciding", nodes: [{ id: "gate" }, { id: "approve" }] },
      { key: "writing", nodes: [{ id: "write" }, { id: "receipt" }] },
    ],
    stepOmissions: [READING, WRITING],
    ...overrides,
  };
}

describe("step omission facts schema", () => {
  it("derives one strict schema per form and refuses absence, extras and malformed kinds by field", () => {
    const schema = stepOmissionFactsSchema({
      fields: [
        { key: "eid", label: "EID", kind: "eid" },
        { key: "lastDay", label: "Last day", kind: "us-date" },
        { key: "kind", label: "Kind", kind: "enum", values: ["a", "b"] },
        { key: "count", label: "Count", kind: "integer", min: 1 },
        { key: "codes", label: "Codes", kind: "text-list" },
        { key: "flag", label: "Flag", kind: "boolean" },
      ],
    });
    assert.deepEqual(
      schema.parse({ eid: "10873698", lastDay: "06/18/2026", kind: "b", count: 2, codes: ["x"], flag: false }),
      { eid: "10873698", lastDay: "06/18/2026", kind: "b", count: 2, codes: ["x"], flag: false },
    );
    assert.equal(schema.safeParse({ eid: "1087369", lastDay: "06/18/2026", kind: "b", count: 2, codes: [], flag: true }).success, false);
    assert.equal(schema.safeParse({ eid: "10873698", lastDay: "2026-06-18", kind: "b", count: 2, codes: [], flag: true }).success, false);
    assert.equal(schema.safeParse({ eid: "10873698", lastDay: "06/18/2026", kind: "c", count: 2, codes: [], flag: true }).success, false);
    assert.equal(schema.safeParse({ eid: "10873698", lastDay: "06/18/2026", kind: "a", count: 0, codes: [], flag: true }).success, false);
    assert.equal(schema.safeParse({ eid: "10873698", lastDay: "06/18/2026", kind: "a", count: 1, codes: [], flag: true, extra: 1 }).success, false);
    assert.equal(schema.safeParse({ eid: "10873698", lastDay: "06/18/2026", kind: "a", count: 1, codes: [] }).success, false);
  });

  it("refuses a form that declares one key twice and an envelope that omits one step twice", () => {
    assert.throws(
      () => stepOmissionFactsSchema({ fields: [{ key: "a", label: "A", kind: "text" }, { key: "a", label: "A2", kind: "text" }] }),
      /declared twice/u,
    );
    assert.equal(StepOmissionsSchema.safeParse([{ step: "reading", facts: {} }, { step: "reading", facts: {} }]).success, false);
    assert.equal(StepOmissionsSchema.safeParse([]).success, false);
    assert.equal(StepOmissionsSchema.safeParse([{ step: "Reading", facts: {} }]).success, false);
  });
});

describe("planStepOmissions", () => {
  it.each([
    ["us-date", "02/29/2028", "02/29/2026", "04/31/2028"],
    ["iso-date", "2028-02-29", "2026-02-29", "2028-04-31"],
  ] as const)("refuses impossible %s facts by field and preserves a valid leap day", (kind, leapDay, ...invalidDates) => {
    const view = graph({
      stepOmissions: [{ ...READING, form: { fields: [{ key: "value", label: "Day", kind }] } }, WRITING],
    });
    for (const value of invalidDates) {
      const plan = planStepOmissions(view, [{ step: "reading", facts: { value } }]);
      assert.deepEqual(plan.refusals, [{
        code: "facts-invalid", step: "reading", message: 'step "reading" omission facts are invalid at: value',
      }]);
      assert.equal(plan.asserted.size, 0);
    }

    const plan = planStepOmissions(view, [{ step: "reading", facts: { value: leapDay } }]);
    assert.deepEqual(plan.refusals, []);
    assert.deepEqual(plan.asserted.get("fold")?.facts, { value: leapDay });
  });

  it("asserts what a producer rebuilds, omits the rest, and never touches a gate", () => {
    const plan = planStepOmissions(graph(), [{ step: "reading", facts: { value: "typed" } }]);
    assert.deepEqual(plan.refusals, []);
    assert.deepEqual([...plan.omitted.entries()], [["read", "reading"]]);
    assert.deepEqual([...plan.asserted.keys()], ["fold"]);
    assert.deepEqual(plan.asserted.get("fold")?.facts, { value: "typed" });
  });

  it("leaves a transaction unrun and rebuilds its receipt from the typed fact", () => {
    const plan = planStepOmissions(graph(), [{ step: "writing", facts: { transactionNumber: "T0001" } }]);
    assert.deepEqual(plan.refusals, []);
    assert.deepEqual([...plan.omitted.entries()], [["write", "writing"]]);
    assert.deepEqual([...plan.asserted.keys()], ["receipt"]);
  });

  it("refuses by name when an executing node reads a node the omission leaves unread", () => {
    const view = graph({ stepOmissions: [{ ...READING, produces: {}, skips: ["read", "fold"] }, WRITING] });
    const plan = planStepOmissions(view, [{ step: "reading", facts: { value: "typed" } }]);
    assert.deepEqual(plan.refusals.map(({ code, step }) => [code, step]), [
      ["dependency-omitted", "deciding"],
      ["dependency-omitted", "deciding"],
    ]);
    assert.match(plan.refusals[0]?.message ?? "", /node "gate" \(step "deciding"\) reads "fold"/u);
    assert.match(plan.refusals[1]?.message ?? "", /node "approve" \(step "deciding"\) reads "fold"/u);
    assert.match(plan.refusals[1]?.message ?? "", /omit step "deciding" too, or include step "reading"/u);
  });

  it("refuses an unknown step, a step without a declaration, and invalid facts — each as a value", () => {
    const plan = planStepOmissions(graph(), [
      { step: "sweeping", facts: {} },
      { step: "deciding", facts: {} },
      { step: "reading", facts: { value: 7 } },
    ]);
    assert.deepEqual(plan.refusals.map(({ code, step }) => [code, step]), [
      ["unknown-step", "sweeping"],
      ["step-not-omittable", "deciding"],
      ["facts-invalid", "reading"],
    ]);
    assert.match(plan.refusals[2]?.message ?? "", /invalid at: value/u);
    assert.equal(plan.asserted.size, 0);
    assert.equal(plan.omitted.size, 0);
  });

  it("throws on a declaration that produces a foreign node or a non-task node", () => {
    assert.throws(
      () => planStepOmissions(graph({ stepOmissions: [{ ...READING, produces: { receipt: () => ({}) }, skips: ["read", "fold"] }] }), [{ step: "reading", facts: { value: "x" } }]),
      /produces node "receipt", which belongs to step "writing"/u,
    );
    assert.throws(
      () => planStepOmissions(graph({ stepOmissions: [{ ...WRITING, produces: { write: () => ({}) }, skips: ["receipt"] }] }), [{ step: "writing", facts: { transactionNumber: "x" } }]),
      /gates and transactions are never substituted/u,
    );
  });
});

describe("stepOmissionCascade", () => {
  it("names the steps an omission forces out, to a fixpoint, and the step that blocks it", () => {
    const rows = stepOmissionCascade(graph());
    assert.deepEqual([...rows.keys()], ["reading", "writing"]);
    assert.deepEqual(rows.get("reading"), { state: "omittable", forces: [] });
    assert.deepEqual(rows.get("writing"), { state: "omittable", forces: [] });

    const blocked = stepOmissionCascade(graph({ stepOmissions: [{ ...READING, produces: {}, skips: ["read", "fold"] }, WRITING] }));
    assert.deepEqual(blocked.get("reading"), { state: "blocked", by: "deciding", forces: [] });

    const chained = stepOmissionCascade(graph({
      stepOmissions: [
        { ...READING, produces: {}, skips: ["read", "fold"] },
        { step: "deciding", form: { fields: [] }, produces: { approve: () => ({}) }, skips: ["gate"], skipsGatesAndTransactions: true },
        WRITING,
      ],
    }));

    assert.deepEqual(chained.get("reading"), { state: "omittable", forces: ["deciding"] });
  });
});

describe("order-only readers", () => {
  const twoWrites = (orderOnlyReaders?: readonly string[]) => graph({
    nodes: [
      { id: "sweep", kind: "transaction", dependsOn: [] },
      { id: "write", kind: "transaction", dependsOn: ["sweep"] },
      { id: "receipt", kind: "task", dependsOn: ["write"] },
    ],
    timeline: [{ key: "sweeping", nodes: [{ id: "sweep" }] }, { key: "writing", nodes: [{ id: "write" }, { id: "receipt" }] }],
    stepOmissions: [{ step: "sweeping", form: { fields: [] }, produces: {}, skips: ["sweep"], skipsGatesAndTransactions: true,
      ...(orderOnlyReaders === undefined ? {} : { orderOnlyReaders }) }, WRITING],
  });

  it("refuses a write after a write done by hand unless the step names it as only waiting", () => {
    assert.deepEqual(planStepOmissions(twoWrites(), [{ step: "sweeping", facts: {} }]).refusals.map(({ code, step }) => [code, step]),
      [["dependency-omitted", "writing"]]);
    assert.equal(stepOmissionCascade(twoWrites(["write"])).get("sweeping")?.state, "omittable");
    assert.deepEqual(planStepOmissions(twoWrites(["write"]), [{ step: "sweeping", facts: {} }]).refusals, []);
  });
});

it("forces declared dependents without a data edge", () => {
  const view = graph({ stepOmissions: [{ ...READING, alsoSkips: ["writing"] }, WRITING] });
  assert.deepEqual(stepOmissionCascade(view).get("reading"), { state: "omittable", forces: ["writing"] });
  const plan = planStepOmissions(view, [{ step: "reading", facts: { value: "typed" } }]);
  assert.deepEqual(plan.refusals.map(row => row.step), ["writing"]);
});

it("scopes ordering exceptions to the omitted dependency", () => {
  const specs = [{ ...READING, orderOnlyReaders: ["write"] }];
  const entries = [{ step: "reading", facts: { value: "typed" } }];
  assert.ok(orderOnlyOmission(specs, entries, "write", "read"));
  assert.equal(orderOnlyOmission(specs, undefined, "write", "read"), false);
  assert.equal(orderOnlyOmission(specs, entries, "write", "fold"), false);
  assert.equal(orderOnlyOmission(specs, entries, "gate", "read"), false);
});

it("classifies all nodes without mutating the request", () => {
  const view = graph();
  const entries = StepOmissionsSchema.parse([{ step: "reading", facts: { value: "typed" } }, { step: "writing", facts: { transactionNumber: "T1" } }]);
  const original = structuredClone(entries);
  const plan = planStepOmissions(view, entries);
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(view.nodes.map(({ id }) => plan.asserted.has(id) ? "assert" : plan.omitted.has(id) ? "skip" : "run"),
    ["skip", "assert", "run", "run", "skip", "assert"]);
  assert.deepEqual(entries, original);
});

it("refuses a reader of a skipped gate", () => {
  const deciding: StepOmissionSpec = { step: "deciding", form: { fields: [] }, produces: {}, skips: ["gate"], skipsGatesAndTransactions: true };
  const plan = planStepOmissions(graph({ stepOmissions: [deciding] }), [{ step: "deciding", facts: {} }]);
  assert.equal(plan.asserted.has("gate"), false);
  assert.equal(plan.omitted.get("gate"), "deciding");
  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0].message, /node "approve".*reads "gate"/u);
});

it("validates cascade probes without running producers", () => {
  const spec = { ...READING, produces: { fold: () => assert.fail("producer ran during planning") } };
  const facts = stepOmissionPlaceholderFacts(spec.form);
  assert.deepEqual(stepOmissionFactsSchema(spec.form).parse(facts), facts);
  const view = graph({ stepOmissions: [spec] });
  assert.deepEqual(planStepOmissions(view, [{ step: spec.step, facts }]).refusals, []);
  assert.deepEqual(stepOmissionCascade(view).get(spec.step), { state: "omittable", forces: [] });
});

it("stops the cascade at an internal unread edge", () => {
  const view = graph({ stepOmissions: [{ ...READING, produces: {}, skips: ["read"] }, WRITING] });
  assert.deepEqual(stepOmissionCascade(view).get("reading"), { state: "blocked", by: "reading", forces: [] });
});

it("marks a skipped evidence read as a stopping point", () => {
  const steps = [{ ...READING, stop: "Original evidence required" }];
  const entries = [{ step: "reading", facts: { value: "typed" } }];
  assert.deepEqual([...planStepOmissions(graph({ stepOmissions: steps }), entries).stopped], ["read"]);
  assert.equal(planStepOmissions(graph(), entries).stopped.size, 0);
});
