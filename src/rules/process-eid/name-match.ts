import { classifyNameSimilarity } from "../matching/name-match.js";

export function processEidNameMatch(ucpathName: string, roster: { livedName: string; legalName?: string }) {
  const lived = classifyNameSimilarity(ucpathName, roster.livedName, 2);
  const legal = classifyNameSimilarity(ucpathName, roster.legalName ?? "", 2);
  const rank = { same: 2, similar: 1, different: 0 };
  if (rank[legal] > rank[lived]) return { tier: legal, matchedAgainst: "legal" as const };
  return { tier: lived, matchedAgainst: lived === "different" ? "none" as const : "lived" as const };
}
