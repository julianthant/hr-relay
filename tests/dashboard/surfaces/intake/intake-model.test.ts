import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { headerCandidateOptionLabel, REJECT_KIND_LABEL } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import {
  correctionEditorLabel, exclusionEditorLabel, INTAKE_REVIEW_CONTROL_NAMES, INTAKE_REVIEW_COPY,
  startRunsLabel,
} from "../../../../src/dashboard/surfaces/intake/intake-review-model.js";
import { intakeListPage, intakeListPageForSelection } from "../../../../src/dashboard/surfaces/intake/intake-list-page-model.js";
import { RowRejectSchema } from "../../../../src/models/intake/manifest.js";

describe("rejection review uses the demo's one vocabulary", () => {
  it("pins every visible label in the table, editors and Start button", () => {
    assert.deepEqual(INTAKE_REVIEW_COPY, {
      tableLabel: "Rows",
      columns: ["Row", "Status", "Field", "Value", "Reason"],
      notChecked: "Rows not checked yet",
      noRejections: "No rejected rows",
      fixCell: "Fix",
      exclude: "Exclude",
      correctedValue: "Corrected value",
      cancel: "Cancel",
      save: "Save",
      reason: "Reason",
      uncheckedBlocker: "rows not checked",
    });
    assert.equal(startRunsLabel(1), "Start 1 run");
    assert.equal(startRunsLabel(3), "Start 3 runs");
    assert.equal(correctionEditorLabel(3, "Employee ID (EID)"), "Correct row 3 · Employee ID (EID)");
    assert.equal(exclusionEditorLabel(6), "Exclude row 6");
    assert.deepEqual(INTAKE_REVIEW_CONTROL_NAMES, {
      correctedValue: "intake-corrected-value",
      exclusionReason: "intake-exclusion-reason",
    });
  });

  it("refuses malformed editor labels instead of minting unstable control context", () => {
    assert.throws(() => correctionEditorLabel(0, "Employee ID (EID)"), /positive source row/u);
    assert.throws(() => correctionEditorLabel(3, "  "), /non-empty target label/u);
    assert.throws(() => exclusionEditorLabel(1.5), /positive source row/u);
  });
});

describe("intake evidence lists stay locally bounded without hiding rows", () => {
  it("bounds every page while preserving exact access to every source row", () => {
    const sourceRows = Array.from({ length: 120 }, (_, index) => index + 1);

    const pages = [0, 1, 2].map((pageIndex) => intakeListPage(sourceRows, pageIndex));

    assert.deepEqual(pages.map((page) => page.items.length), [50, 50, 20]);
    assert.deepEqual(pages.flatMap((page) => page.items), sourceRows);
  });

  it("refuses an out-of-range page instead of rendering a false empty state", () => {
    assert.throws(
      () => intakeListPage(["row 1", "row 2"], 1),
      /intake list page 2 is outside 1 page for 2 items/u,
    );
  });

  it("keeps every remaining row reachable when the current final page shrinks away", () => {
    const remainingRows = ["row 1", "row 2", "row 3", "row 4", "row 5", "row 6", "row 7", "row 8"];

    const page = intakeListPageForSelection(remainingRows, "rerun:prior:added", {
      owner: "rerun:prior:added",
      totalItems: 52,
      pageIndex: 1,
    });

    assert.deepEqual(
      { pageIndex: page.pageIndex, totalItems: page.totalItems, items: page.items },
      { pageIndex: 0, totalItems: 8, items: remainingRows },
    );
  });

  it("refuses a malformed prior page instead of hiding it behind a shrink reset", () => {
    assert.throws(
      () => intakeListPageForSelection(["row 1"], "rerun:prior:added", {
        owner: "rerun:prior:added",
        totalItems: 2,
        pageIndex: 1,
      }),
      /intake list page 2 is outside 1 page for 2 items/u,
    );
  });
});

describe("header row choices", () => {
  it("names the 1-based row and its filled cells", () => {
    assert.equal(
      headerCandidateOptionLabel({ rowIndex: 3, cells: ["Employee ID", "", "Legal Name"], confidence: 0.9612 }),
      "Row 4: Employee ID · Legal Name",
    );
  });
});

describe("the rejection reason names what an operator can act on", () => {

  const servedKinds = RowRejectSchema.options.map((option) => option.shape.kind.value);

  it("answers every kind the schema can serve, and no kind it cannot", () => {
    assert.deepEqual([...servedKinds].sort(), Object.keys(REJECT_KIND_LABEL).sort());
  });

  it("never falls back to the wire's own discriminant", () => {
    for (const kind of servedKinds) {
      const label = REJECT_KIND_LABEL[kind];
      assert.notEqual(label, kind, `the ${kind} reason still prints the wire discriminant`);
      assert.ok(!label.includes("-"), `the ${kind} reason reads like an identifier: ${label}`);
    }
  });
});
