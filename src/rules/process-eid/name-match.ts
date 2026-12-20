import { levenshteinDistance } from "../matching/levenshtein.js";

const tokens = (value: string) => value.toLowerCase().replace(/[^a-z\s]/gu, " ").split(/\s+/u).filter(Boolean);

export function processEidNameTier(left: string, right: string): "same" | "similar" | "different" {
  const a = tokens(left), b = tokens(right);
  if (!a.length || !b.length) return "different";
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let variant = false;
  for (const token of short) {
    const best = Math.min(...long.map(other => levenshteinDistance(token, other)));
    if (best > 2) return "different";
    if (best > 0) variant = true;
  }
  return variant ? "similar" : "same";
}

export function processEidNameMatch(ucpathName: string, roster: { livedName: string; legalName?: string }) {
  const lived = processEidNameTier(ucpathName, roster.livedName);
  const legal = processEidNameTier(ucpathName, roster.legalName ?? "");
  const rank = { same: 2, similar: 1, different: 0 };
  if (rank[legal] > rank[lived]) return { tier: legal, matchedAgainst: "legal" as const };
  return { tier: lived, matchedAgainst: lived === "different" ? "none" as const : "lived" as const };
}
