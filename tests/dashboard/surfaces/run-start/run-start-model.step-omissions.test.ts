import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { foldStepOmissionFacts } from "../../../../src/dashboard/surfaces/run-start/run-start-omission-fold.js";
import {
  forcedStepOmissions, handOffStepOmissions, initialStepOmissionDraft, omittedStepViews, toggleStepSelection, type StepOmissionStepView,
} from "../../../../src/dashboard/surfaces/run-start/run-start-omission-model.js";
import { StepOmissionFormSchema, type StepOmissionForm } from "../../../../src/models/workflow/step-omission.js";

const EVERY_KIND: StepOmissionForm = StepOmissionFormSchema.parse({
  fields: [
    { key: "note", label: "Note", kind: "text" },
    { key: "lastDayWorked", label: "Last day worked", kind: "us-date", help: "MM/DD/YYYY" },
    { key: "emplId", label: "Employee id", kind: "eid" },
    { key: "hours", label: "Hours", kind: "integer", min: 1 },
    { key: "reviewed", label: "Reviewed", kind: "boolean" },
    { key: "status", label: "Status", kind: "enum", values: ["Approved", "Pending"] },
    { key: "codes", label: "Codes", kind: "text-list" },
  ],
});

const COMPLETE_DRAFT = Object.freeze({
  note: "  filed by hand  ",
  lastDayWorked: "06/30/2026",
  emplId: "10873698",
  hours: "8",
  reviewed: true,
  status: "Approved",
  codes: "REG\n\n  OT  \n",
});

describe("an omission form starts EMPTY", () => {
  it("seeds every typed kind with nothing and only a checkbox with an answer", () => {
    assert.deepEqual(initialStepOmissionDraft(EVERY_KIND), {
      note: "",
      lastDayWorked: "",
      emplId: "",
      hours: "",
      reviewed: false,
      status: "",
      codes: "",
    });
  });

  it("refuses every empty typed field by name rather than filling one in", () => {
    const fold = foldStepOmissionFacts(EVERY_KIND, initialStepOmissionDraft(EVERY_KIND));
    assert.equal(fold.state, "invalid");
    if (fold.state !== "invalid") return;
    assert.deepEqual(
      Object.keys(fold.errors).sort(),
      ["emplId", "hours", "lastDayWorked", "note", "status"],
      "every kind whose declared schema requires a value must be refused when it has none",
    );
    assert.equal(fold.errors["reviewed"], undefined);
    assert.equal(fold.errors["codes"], undefined);
  });
});

describe("a complete draft reads as the facts the declared schema produces", () => {
  it("reads each kind as its own shape, TRIMMED exactly as the schema trims it", () => {
    const fold = foldStepOmissionFacts(EVERY_KIND, COMPLETE_DRAFT);
    assert.equal(fold.state, "facts", fold.state === "invalid" ? JSON.stringify(fold.errors) : "");
    if (fold.state !== "facts") return;
    assert.deepEqual(fold.facts, {
      note: "filed by hand",
      lastDayWorked: "06/30/2026",
      emplId: "10873698",
      hours: 8,
      reviewed: true,
      status: "Approved",
      codes: ["REG", "OT"],
    });
  });
});

describe("a typed date with a year below 1000", () => {
  it.each(["us-date", "iso-date"] as const)("is refused on its own %s field", (kind) => {
    const form = StepOmissionFormSchema.parse({ fields: [{ key: "day", label: "Day", kind }] });
    const fold = foldStepOmissionFacts(form, { day: "08/03/0020" });
    assert.equal(fold.state, "invalid");
    if (fold.state !== "invalid") return;
    assert.deepEqual(Object.keys(fold.errors), ["day"]);
  });
});

describe("every kind's refusal is the declared schema's own", () => {
  const cases: readonly (readonly [string, string, string | boolean])[] = [
    ["note", "an empty text field", "   "],
    ["lastDayWorked", "a date that is not MM/DD/YYYY", "6/30/2026"],
    ["lastDayWorked", "a two-digit year", "06/30/26"],
    ["emplId", "an employee id of seven digits", "1087369"],
    ["emplId", "an employee id with a letter", "1087369X"],
    ["hours", "a number that is not whole", "8.5"],
    ["hours", "a number below the declared minimum", "0"],
    ["hours", "text where a number is asked for", "eight"],
    ["status", "a value outside the declared enum", "Rejected"],
    ["reviewed", "a string where a yes/no answer is asked for", "yes"],
  ];
  for (const [field, why, value] of cases) {
    it(`refuses ${why}, at ${field}`, () => {
      const fold = foldStepOmissionFacts(EVERY_KIND, { ...COMPLETE_DRAFT, [field]: value });
      assert.equal(fold.state, "invalid");
      if (fold.state !== "invalid") return;
      assert.deepEqual(Object.keys(fold.errors), [field], "the refusal named the wrong control");
      assert.ok((fold.errors[field] ?? "").length > 0, "a refusal with no sentence is not drawable");
    });
  }

  it("accepts an empty text-list, because the declared schema does", () => {
    const fold = foldStepOmissionFacts(EVERY_KIND, { ...COMPLETE_DRAFT, codes: "  \n  " });
    assert.equal(fold.state, "facts");
    if (fold.state !== "facts") return;
    assert.deepEqual(fold.facts["codes"], []);
  });
});

const CASCADING_STEPS: readonly StepOmissionStepView[] = Object.freeze([
  { key: "read", label: "Read", control: { state: "omittable", form: EVERY_KIND, forces: ["stage"] } },
  { key: "stage", label: "Stage", control: { state: "omittable", form: { fields: [{ key: "note", label: "Note", kind: "text" }] }, forces: [] } },
  { key: "finalize", label: "Finalize", control: { state: "required", reason: "This workflow requires every node in this step." } },
]);
const HAND_DONE_STEPS: readonly StepOmissionStepView[] = Object.freeze([
  { key: "read", label: "Read", control: { state: "omittable", form: EVERY_KIND, forces: ["finish"] } },
  { key: "finish", label: "Finish", control: { state: "omittable", form: { fields: [] }, forces: [] } },
]);

describe("a step done by hand is never forced off", () => {
  it("stays included and is named for the operator to turn off", () => {
    const next = toggleStepSelection(HAND_DONE_STEPS, ["read", "finish"], "read", false);
    assert.deepEqual(next, ["finish"]);
    assert.deepEqual([...forcedStepOmissions(HAND_DONE_STEPS, next)], []);
    assert.deepEqual([...handOffStepOmissions(HAND_DONE_STEPS, next)], [["finish", ["read"]]]);
    assert.deepEqual([...handOffStepOmissions(HAND_DONE_STEPS, toggleStepSelection(HAND_DONE_STEPS, next, "finish", false))], []);
  });

  it("keeps a form action turned off by hand off when its read is restored", () => {
    const off = toggleStepSelection(HAND_DONE_STEPS, toggleStepSelection(HAND_DONE_STEPS, ["read", "finish"], "read", false), "finish", false);
    assert.deepEqual(off, []);
    assert.deepEqual(toggleStepSelection(HAND_DONE_STEPS, off, "read", true), ["read"]);
  });
});

describe("the cascade locks exactly what the planner would refuse", () => {
  it("names nobody while every step is included", () => {
    assert.deepEqual([...forcedStepOmissions(CASCADING_STEPS, ["read", "stage", "finalize"])], []);
  });

  it("takes the forced step out with the forcing one, and locks it there", () => {
    const next = toggleStepSelection(CASCADING_STEPS, ["read", "stage", "finalize"], "read", false);
    assert.deepEqual(next, ["finalize"], "omitting `read` must drag `stage` out with it");
    assert.deepEqual([...forcedStepOmissions(CASCADING_STEPS, next)], [["stage", ["read"]]]);
    assert.deepEqual(toggleStepSelection(CASCADING_STEPS, next, "stage", true), next);
  });

  it("puts the forced step back when the choice that held it out is undone", () => {
    const omitted = toggleStepSelection(CASCADING_STEPS, ["read", "stage", "finalize"], "read", false);
    assert.deepEqual(
      toggleStepSelection(CASCADING_STEPS, omitted, "read", true),
      ["read", "stage", "finalize"],
    );
  });

  it("never moves a required step", () => {
    const all = ["read", "stage", "finalize"];
    assert.deepEqual(toggleStepSelection(CASCADING_STEPS, all, "finalize", false), all);
  });

  it("keeps the result in timeline order however the presses arrive", () => {
    const withoutStage = toggleStepSelection(CASCADING_STEPS, ["read", "stage", "finalize"], "stage", false);
    assert.deepEqual(toggleStepSelection(CASCADING_STEPS, withoutStage, "stage", true), ["read", "stage", "finalize"]);
  });

  it("refuses a toggle for a step this workflow does not declare", () => {
    assert.throws(
      () => toggleStepSelection(CASCADING_STEPS, ["read"], "invented", false),
      /does not declare/u,
    );
  });

  it("reads the omitted steps in timeline order, and only the omittable ones", () => {
    assert.deepEqual(
      omittedStepViews(CASCADING_STEPS, ["finalize"]).map((step) => step.key),
      ["read", "stage"],
    );
  });
});
