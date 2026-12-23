import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { z } from "zod";
import { rerunStage } from "../../../../src/dashboard/surfaces/intake/intake-rerun-model.js";
import { rejectReasonText } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import {
  defaultIntakeStep, intakeRowLines, intakeStep, lastCheckedSession, uncheckedChanges,
} from "../../../../src/dashboard/surfaces/intake/intake-stage-model.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import {
  FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_MAPPING, FIXTURE_INTAKE_RERUN, FIXTURE_INTAKE_VALIDATED,
} from "../../../support/fixtures/dashboard/fixture-intake.js";

const CHANGED_AT = "2026-08-21T18:30:00.000Z";

function checkedFixture() {
  const checked = lastCheckedSession(FIXTURE_INTAKE_VALIDATED, undefined);
  assert.ok(checked !== undefined);
  return checked;
}

function afterChange(change: Partial<z.input<typeof IntakeSessionWireSchema>>): IntakeSessionWire {
  return IntakeSessionWireSchema.parse({
    ...FIXTURE_INTAKE_VALIDATED, state: "mapping", validation: { state: "none" }, expectedVersion: FIXTURE_INTAKE_VALIDATED.expectedVersion + 1, ...change,
  });
}

const CORRECTED = afterChange({ corrections: [{ sourceRow: 3, field: "emplId", correctedValue: "10873698", correctedAt: CHANGED_AT }] });

describe("the step a session opens on", () => {
  it("follows what the session still needs", () => {
    assert.equal(defaultIntakeStep(FIXTURE_INTAKE_MAPPING, undefined), "columns");
    assert.equal(defaultIntakeStep(FIXTURE_INTAKE_VALIDATED, checkedFixture()), "rows");
    assert.equal(defaultIntakeStep(FIXTURE_INTAKE_MANIFEST, checkedFixture()), "start");
  });

  it("refuses an undeclared step", () => {
    assert.equal(intakeStep("rows"), "rows");
    assert.throws(() => intakeStep("manifest"), /undeclared step: manifest/u);
  });
});

describe("the last check stays readable after a fix", () => {
  it("is kept while the layout and matched columns are the ones it checked", () => {
    assert.equal(lastCheckedSession(CORRECTED, checkedFixture()), checkedFixture());
  });

  it.each([
    ["the matched columns change", { bindings: FIXTURE_INTAKE_VALIDATED.bindings.slice(0, 1) }],
    ["the row count changes", { rowCount: FIXTURE_INTAKE_VALIDATED.rowCount + 1 }],
    ["another session is served", { intakeSessionId: FIXTURE_INTAKE_MAPPING.intakeSessionId }],
  ])("is dropped when %s", (_name, change) => {
    assert.equal(lastCheckedSession(afterChange(change), checkedFixture()), undefined);
  });

  it("counts the rows changed since that check", () => {
    assert.equal(uncheckedChanges(FIXTURE_INTAKE_VALIDATED, checkedFixture()), 0);
    assert.equal(uncheckedChanges(CORRECTED, checkedFixture()), 1);
    assert.equal(uncheckedChanges(afterChange({
      corrections: CORRECTED.corrections, exclusions: [{ sourceRow: 1, reason: "Listed twice", excludedAt: CHANGED_AT }],
    }), checkedFixture()), 2);
  });
});

describe("one table holds every row", () => {
  it("lists each source row once under All and only the refused ones under Rejected", () => {
    const all = intakeRowLines(FIXTURE_INTAKE_VALIDATED, checkedFixture(), "all");
    assert.deepEqual(all.map(line => `${String(line.sourceRow)} ${line.status}`), [
      "1 Rejected", "2 Ready", "3 Rejected", "4 Ready", "5 Rejected", "6 Rejected", "7 Ready",
    ]);
    assert.deepEqual(intakeRowLines(FIXTURE_INTAKE_VALIDATED, checkedFixture(), "rejected").map(line => line.sourceRow), [1, 3, 5, 6]);
  });

  it("offers a fix only for a cell and an exclusion for every open rejected row", () => {
    const lines = intakeRowLines(FIXTURE_INTAKE_VALIDATED, checkedFixture(), "all");
    assert.deepEqual(lines.filter(line => line.fix !== undefined).map(line => [line.sourceRow, line.fix]), [[3, "emplId"]]);
    assert.deepEqual(lines.filter(line => line.editable).map(line => line.sourceRow), [1, 3, 5, 6]);
  });

  it("shows a corrected value and an exclusion reason in their rows", () => {
    const session = afterChange({ corrections: CORRECTED.corrections, exclusions: [{ sourceRow: 1, reason: "Listed twice", excludedAt: CHANGED_AT }] });
    const [first, second] = intakeRowLines(session, checkedFixture(), "rejected");
    assert.deepEqual([first?.status, first?.reason, first?.editable], ["Excluded", "Listed twice", false]);
    assert.deepEqual([second?.status, second?.value, second?.editable], ["Corrected", "10873698", true]);
  });

  it("shows a correction the last check still refused as Rejected", () => {
    const session = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_VALIDATED, corrections: CORRECTED.corrections });
    const checked = lastCheckedSession(session, undefined);
    assert.ok(checked !== undefined);
    assert.equal(intakeRowLines(session, checked, "all").find(line => line.sourceRow === 3)?.status, "Rejected");
  });

  it("shows the started values after runs start and offers no change", () => {
    const checked = lastCheckedSession(FIXTURE_INTAKE_MANIFEST, undefined);
    assert.ok(checked !== undefined);
    const lines = intakeRowLines(FIXTURE_INTAKE_MANIFEST, checked, "all");
    assert.deepEqual(lines.filter(line => line.status === "Started").map(line => [line.sourceRow, line.value]), [
      [2, "10101010 · Morrow, Bea"], [4, "10554120 · Ramirez, Sofia"], [7, "10221844 · Okonkwo, Amara"],
    ]);
    assert.ok(lines.every(line => !line.editable && line.fix === undefined));
  });
});

describe("a rejection keeps the reason Relay served", () => {
  it("drops only the repeated field name and the empty validator text", () => {
    const { validation } = FIXTURE_INTAKE_VALIDATED;
    assert.ok(validation.state === "validated");
    const cell = validation.rejected.find(reject => reject.kind === "cell-coercion");
    const crossField = validation.rejected.find(reject => reject.kind === "cross-field");
    assert.ok(cell !== undefined && crossField !== undefined);
    assert.equal(rejectReasonText({ ...cell, reason: "is too short (Employee ID)" }, "Employee ID"), "Is too short");
    assert.equal(rejectReasonText({ ...crossField, reason: "Invalid input" }, ""), "Invalid input");
    assert.equal(rejectReasonText({ ...crossField, reason: "End is before start" }, ""), "Fields disagree: End is before start");
  });
});

describe("the earlier import is compared in plain words", () => {
  it("says when nothing was compared, and is absent after runs start", () => {
    assert.deepEqual(rerunStage(FIXTURE_INTAKE_VALIDATED), { kind: "not-compared" });
    assert.deepEqual(rerunStage(FIXTURE_INTAKE_MANIFEST), { kind: "none" });
    assert.deepEqual(rerunStage({ ...FIXTURE_INTAKE_VALIDATED, state: "discarded" }), { kind: "none" });
  });

  it("names counts, changed parts and rows without a hash or an ID", () => {
    const stage = rerunStage(FIXTURE_INTAKE_RERUN);
    assert.deepEqual(stage.kind === "changed" ? { ...stage, rows: stage.rows.map(({ key: _key, ...row }) => row) } : stage, {
      kind: "changed",
      createdAt: FIXTURE_INTAKE_RERUN.rerun?.createdAt,
      counts: "1 new · 1 changed · 1 not in this file · 1 unchanged",
      alsoChanged: "Columns",
      rows: [
        { change: "New", sourceRow: 2, value: "10101010 · Morrow, Bea", fields: [] },
        { change: "Changed", sourceRow: 7, value: "", fields: [{ label: "Full Name", was: "Okonkwo, A.", now: "Okonkwo, Amara" }] },
        { change: "Not in this file", sourceRow: 4, value: "10554120 · Ramirez, Sofia", fields: [] },
      ],
    });
  });
});
