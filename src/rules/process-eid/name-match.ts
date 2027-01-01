import { classifyNameSimilarity } from "../matching/name-match.js";

export function processEidNameMatch(ucpathName: string, roster: { livedName: string; legalName?: string }) {
  const lived = classifyNameSimilarity(ucpathName, roster.livedName, 2);
  if (lived === "same") return { tier: lived, matchedAgainst: "lived" } as const;
  const legal = classifyNameSimilarity(ucpathName, roster.legalName ?? "", 2);
  if (legal === "same") return { tier: legal, matchedAgainst: "legal" } as const;
  return { tier: lived === "similar" || legal === "similar" ? "similar" : "different", matchedAgainst: "none" } as const;
}
