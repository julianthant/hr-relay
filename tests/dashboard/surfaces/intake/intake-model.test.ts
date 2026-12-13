
import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { headerCandidateOptionLabel, layoutFingerprint, layoutMetaItems, suggestionProposalText } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import {
  correctionEditorLabel, correctionText, exclusionEditorLabel, INTAKE_REVIEW_CONTROL_NAMES, INTAKE_REVIEW_COPY,
  REJECT_KIND_LABEL, rejectionReviewEligibility, rejectionReviewLabel, startRunsLabel,
} from "../../../../src/dashboard/surfaces/intake/intake-review-model.js";
import { intakeListPage, intakeListPageForSelection } from "../../../../src/dashboard/surfaces/intake/intake-list-page-model.js";
import { RowRejectSchema } from "../../../../src/models/intake/manifest.js";
import { IntakeRowCorrectionSchema } from "../../../../src/models/intake/session.js";
import { SuggestionSchema } from "../../../../src/models/intake/suggestions.js";
import { IntakeSessionWireSchema,type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import {
FIXTURE_INTAKE_MAPPING,
FIXTURE_INTAKE_VALIDATED,
} from "../../../support/fixtures/dashboard/fixture-intake.js";

describe("rejection review uses the demo's one vocabulary and one eligibility door", () => {
  it("pins every visible label in the table, editors, review acknowledgement and Well summaries", () => {
    assert.deepEqual(INTAKE_REVIEW_COPY, {
      tableLabel: "Rejected rows",
      columns: ["Row", "Kind", "Field / column", "Why", "Resolve"],
      noRejectionsTitle: "No rejections",
      noRejectionsDescription: "Every source row coerced and parsed cleanly against the bound fields. There is no list to review, so the plan is ready.",
      fixCell: "Fix cell",
      exclude: "Exclude…",
      correctedValue: "Corrected value",
      correctionDescription: "The source file is never rewritten. The correction is recorded in the manifest with the original beside it, and the value is re-coerced and re-parsed before it can become valid.",
      cancel: "Cancel",
      reCoerce: "Re-coerce this cell",
      reason: "Reason",
      exclusionError: "An exclusion without a reason is a row that vanished. Say why.",
      exclusionDescription: "Recorded in the manifest with a timestamp, so the receipt can never imply every source row ran.",
      exclusionPlaceholder: "duplicate export line — already filed last week",
      excludeWithReason: "Exclude with this reason",
      corrections: "Corrections",
      exclusions: "Exclusions",
      reviewDescription: "Rejection history includes corrected and excluded rows.",
      unresolvedBlocker: "rejection history has not been reviewed",
    });
    assert.equal(rejectionReviewLabel(1), "I have read all 1 rejected row");
    assert.equal(rejectionReviewLabel(4), "I have read all 4 rejected rows");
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

  it("refuses the client-side Run offer until the exact served rejection set is acknowledged", () => {
    const unreviewed = rejectionReviewEligibility(FIXTURE_INTAKE_VALIDATED, undefined);
    assert.equal(unreviewed.kind, "required");
    if (unreviewed.kind !== "required") return;
    assert.equal(unreviewed.rejectedRows, 4);
    assert.equal(unreviewed.reviewed, false);

    const reviewed = rejectionReviewEligibility(FIXTURE_INTAKE_VALIDATED, unreviewed.reviewKey);
    assert.equal(reviewed.kind, "required");
    assert.equal(reviewed.kind === "required" ? reviewed.reviewed : false, true);
  });

  it("revokes an acknowledgement when authority serves a newer session version", () => {
    const reviewed = rejectionReviewEligibility(FIXTURE_INTAKE_VALIDATED, undefined);
    assert.equal(reviewed.kind, "required");
    if (reviewed.kind !== "required") return;

    const newer = IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_VALIDATED,
      expectedVersion: FIXTURE_INTAKE_VALIDATED.expectedVersion + 1,
    });
    const stale = rejectionReviewEligibility(newer, reviewed.reviewKey);
    assert.equal(stale.kind, "required");
    assert.equal(stale.kind === "required" ? stale.reviewed : true, false);
  });

  it("does not require a review when the validated session has no rejected rows", () => {
    const clean = IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_VALIDATED,
      validation: {
        ...FIXTURE_INTAKE_VALIDATED.validation,
        rejected: [],
      },
    });
    assert.deepEqual(rejectionReviewEligibility(clean, "stale acknowledgement"), {
      kind: "not-required",
      rejectedRows: 0,
    });
  });
});

describe("intake evidence lists stay locally bounded without hiding rows", () => {
  it("bounds every page while preserving exact access to every source row", () => {
    const sourceRows = Array.from({ length: 23 }, (_, index) => index + 1);

    const pages = [0, 1, 2].map((pageIndex) => intakeListPage(sourceRows, pageIndex));

    assert.deepEqual(pages.map((page) => page.items), [
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      [21, 22, 23],
    ]);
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
      totalItems: 12,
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

describe("ranks header candidates beside their mapping", () => {
  it("prints the row 1-based, the rank at two places, and the row's own cells after it", () => {
    assert.equal(
      headerCandidateOptionLabel({ rowIndex: 3, cells: ["Employee ID", "", "Legal Name"], confidence: 0.9612 }),
      "row 4 · confidence 0.96 — Employee ID · Legal Name",
    );
  });

  it("keeps the rank a RANK — 1 reads 1.00, never 100%", () => {
    const label = headerCandidateOptionLabel({ rowIndex: 0, cells: ["A"], confidence: 1 });
    assert.ok(label.includes("confidence 1.00"), label);
    assert.ok(!label.includes("%"), label);
  });

  it("draws every candidate the mock fixture serves, each carrying its rank", () => {
    assert.ok(FIXTURE_INTAKE_MAPPING.headerCandidates.length > 0);
    for (const candidate of FIXTURE_INTAKE_MAPPING.headerCandidates) {
      assert.match(headerCandidateOptionLabel(candidate), /^row \d+ · confidence \d\.\d\d — /u);
    }
  });
});

describe("a proposal's reason and its rank are one thought", () => {
  it("parenthesises the score after the reasons, in the scorer's own order", () => {
    assert.equal(
      suggestionProposalText(
        SuggestionSchema.parse({
          targetFieldId: "emplId",
          sourceColumnId: "ZW1wbG95ZWUtaWQ",
          score: 0.9412,
          why: ["alias-exact", "samples-parse"],
          ambiguous: false,
        }),
      ),
      "known header, its values parse (0.94)",
    );
  });

  it("has a word for every reason the real scorer produced on the fixture", () => {
    assert.ok(FIXTURE_INTAKE_MAPPING.suggestions.length > 0);
    for (const proposal of FIXTURE_INTAKE_MAPPING.suggestions) {
      const text = suggestionProposalText(proposal);
      assert.ok(!text.includes("undefined"), `${proposal.targetFieldId}: ${text}`);
      assert.match(text, /\(\d\.\d\d\)$/u);
    }
  });
});

describe("the layout every decision on the screen is fenced against", () => {
  it("echoes the header row 1-based and the fingerprint's first eight", () => {
    assert.deepEqual(layoutMetaItems(FIXTURE_INTAKE_MAPPING), [
      `header row ${String((FIXTURE_INTAKE_MAPPING.headerRowIndex ?? 0) + 1)}`,
      `layout ${(FIXTURE_INTAKE_MAPPING.headerFingerprint ?? "").slice(0, 8)}`,
    ]);
  });

  it("keeps the full fenced fingerprint available behind the compact footer value", () => {
    assert.equal(layoutFingerprint(FIXTURE_INTAKE_MAPPING), FIXTURE_INTAKE_MAPPING.headerFingerprint);
  });

  it("is ABSENT before a header row is settled — there is no layout to name yet", () => {
    const unsettled: IntakeSessionWire = {
      ...FIXTURE_INTAKE_MAPPING,
      headerRowIndex: null,
      headerFingerprint: null,
    };
    assert.deepEqual(layoutMetaItems(unsettled), []);
    assert.equal(layoutFingerprint(unsettled), undefined);
  });
});

describe("a correction is listed, and the half nothing serves is not invented", () => {
  it("names the field the operator corrected and the value they put there", () => {
    assert.equal(
      correctionText(
        IntakeRowCorrectionSchema.parse({
          sourceRow: 7,
          field: "emplId",
          correctedValue: "10012345",
          correctedAt: "2026-08-21T18:04:00.000Z",
        }),
        "Employee ID (EID)",
      ),
      "Employee ID (EID) → “10012345”",
    );
  });

  it("never spells an ORIGINAL — `IntakeRowCorrectionSchema` carries none", () => {
    const text = correctionText(
      IntakeRowCorrectionSchema.parse({
        sourceRow: 2,
        field: "name",
        correctedValue: "Ada Lovelace",
        correctedAt: "2026-08-21T18:04:00.000Z",
      }),
      "Legal name",
    );
    assert.equal(text.split("“").length - 1, 1);
  });
});

describe("the rejection badge names what an operator can act on", () => {

  const servedKinds = RowRejectSchema.options.map((option) => option.shape.kind.value);

  it("answers every kind the schema can serve, and no kind it cannot", () => {
    assert.deepEqual([...servedKinds].sort(), Object.keys(REJECT_KIND_LABEL).sort());
  });

  it("never falls back to the wire's own discriminant", () => {
    for (const kind of servedKinds) {
      const label = REJECT_KIND_LABEL[kind];
      assert.notEqual(label, kind, `the ${kind} badge still prints the wire discriminant`);
      assert.ok(!label.includes("-"), `the ${kind} badge reads like an identifier: ${label}`);
    }
  });
});
