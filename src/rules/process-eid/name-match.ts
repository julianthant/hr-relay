import { classifyNameSimilarity } from "../matching/name-match.js";

export function processEidNameTier(left: string, right: string): "same" | "similar" | "different" {
  return classifyNameSimilarity(left, right, 2);
}

export function processEidNameMatch(ucpathName: string, roster: { livedName: string; legalName?: string }) {
  const lived = processEidNameTier(ucpathName, roster.livedName);
  const legal = processEidNameTier(ucpathName, roster.legalName ?? "");
  const rank = { same: 2, similar: 1, different: 0 };
  if (rank[legal] > rank[lived]) return { tier: legal, matchedAgainst: "legal" as const };
  return { tier: lived, matchedAgainst: lived === "different" ? "none" as const : "lived" as const };
}
