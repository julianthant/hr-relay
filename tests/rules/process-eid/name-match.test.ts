import { describe, expect, it } from "vitest";
import { processEidNameMatch } from "../../../src/rules/process-eid/name-match.js";
const processEidNameTier = (left: string, livedName: string) => processEidNameMatch(left, { livedName }).tier;

describe("Process EID source name matching", () => {
  it.each([
    ["Sampleworker, Jordan", "Jordan Sampleworker", "same"],
    ["Jordan Rae Sampleworker", "Jordan Sampleworker", "same"],
    ["Jordan Stone", "Jordan Stoney", "similar"],
    ["Jordan Sampleworker", "Jordxx Sampleworker", "similar"],
    ["Jordan Sampleworker", "Jorxxx Sampleworker", "different"],
    ["", "Jordan Sampleworker", "different"],
    ["Lee Lee", "Lee Ray", "different"],
    ["Míra 林", "林, Mi\u0301ra", "same"],
    ["Mira नीला", "Mira नाला", "similar"],
    ["Ma\u0301ra", "Ma\u0301ra", "different"],
    ["Ab林cd", "Ab林cd", "different"],
    ["林 明", "明 林", "same"],
  ])("compares %s against %s as %s", (left, right, tier) => expect(processEidNameTier(left, right)).toBe(tier));

  it("requires more than one token per spelling before accepting an identity", () => {
    expect(processEidNameTier("lee", "lee")).toBe("different");
    expect(processEidNameTier("lee ray", "lee")).toBe("different");
    expect(processEidNameMatch("Ab林cd", { livedName: "Ab cd", legalName: "Ab林cd" })).toEqual({
      tier: "different", matchedAgainst: "none",
    });
    expect(processEidNameMatch("lee ray", { livedName: "lee", legalName: "ray" })).toEqual({
      tier: "different", matchedAgainst: "none",
    });
  });

  it("assigns overlapping token candidates without reusing the same position", () => {
    expect(processEidNameTier("aaaa baaa", "aaaa aabb")).toBe("similar");
    expect(processEidNameTier("aaaa baaa", "aaaa bbbb")).toBe("different");
    expect(processEidNameTier("lee lee", "lee ray lee")).toBe("same");
  });

  it("chooses the best legal spelling and retains lived on a tie", () => {
    expect(processEidNameMatch("Jordan Stoney", { livedName: "Jordan Stone", legalName: "Jordan Stoney" })).toEqual({ tier: "same", matchedAgainst: "legal" });
    expect(processEidNameMatch("Jordan Stone", { livedName: "Jordan Stone", legalName: "Jordan Stone" })).toEqual({ tier: "same", matchedAgainst: "lived" });
  });
});
