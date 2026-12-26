import { expect, it } from "vitest";
import { ReviewPickContentSchema } from "../../../src/models/workflow/review-spec.js";

it.each([[0, false], [1, true], [2, false]] as const)("checks warning cell %i against its own row", (warningCell, valid) => {
  const pick = ReviewPickContentSchema.safeParse({
    title: "Choose a match", columns: ["Name", "Result", "Team"], question: { title: "Who?", context: "Review" },
    rows: [{ cells: ["Rivera", "Needs review"], warningCell }],
  });
  expect(pick.success).toBe(valid);
});
