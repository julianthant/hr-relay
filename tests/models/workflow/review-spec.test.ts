import { expect, it } from "vitest";
import { ReviewPickContentSchema } from "../../../src/models/workflow/review-spec.js";

function pickWithWarning(warningCell: number) {
  return ReviewPickContentSchema.safeParse({
    title: "Choose a match", columns: ["Name", "Result", "Team"], question: { title: "Who?", context: "Review" },
    rows: [{ cells: ["Rivera", "Needs review"], warningCell }],
  });
}

it.each([[0, false], [1, true]] as const)("checks warning cell %i against its own row", (warningCell, valid) => {
  expect(pickWithWarning(warningCell).success).toBe(valid);
});

it("rejects a warning in a declared column absent from this row", () => {
  const pick = pickWithWarning(2);
  expect(pick.success).toBe(false);
  expect(pick.error?.issues[0]?.path).toEqual(["rows", 0, "warningCell"]);
});
