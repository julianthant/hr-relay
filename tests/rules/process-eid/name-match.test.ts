import { describe, expect, it } from "vitest";
import { processEidNameMatch, processEidNameTier } from "../../../src/rules/process-eid/name-match.js";
describe("Process EID source name matching", () => {
  it.each([
    ["Sampleworker, Jordan", "Jordan Sampleworker", "same"],
    ["Jordan Rae Sampleworker", "Jordan Sampleworker", "same"],
    ["Jordan Stone", "Jordan Stoney", "similar"],
    ["Jordan Sampleworker", "Jordxx Sampleworker", "similar"],
    ["Jordan Sampleworker", "Jorxxx Sampleworker", "different"],
    ["", "Jordan Sampleworker", "different"],
    ["Lee Lee", "Lee Ray", "same"],
  ])("compares %s against %s as %s", (left, right, tier) => expect(processEidNameTier(left, right)).toBe(tier));
  it("chooses the best legal spelling and retains lived on a tie", () => {
    expect(processEidNameMatch("Jordan Stoney", { livedName: "Jordan Stone", legalName: "Jordan Stoney" })).toEqual({ tier: "same", matchedAgainst: "legal" });
    expect(processEidNameMatch("Jordan Stone", { livedName: "Jordan Stone", legalName: "Jordan Stone" })).toEqual({ tier: "same", matchedAgainst: "lived" });
  });
});
