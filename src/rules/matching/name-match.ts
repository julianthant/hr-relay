
import { z } from "zod";
import { levenshteinDistance } from "./levenshtein.js";

function normalizeName(value: string): string {
  return value.normalize("NFC").toLowerCase().normalize("NFC");
}

export function matchesExactPersonName(displayed: string, requested: string): boolean {
  const key = (name: string): string => {
    const parts = normalizeName(name).trim().replace(/\.(?=\s|,|$)/gu, "").split(",").map(part => part.trim());
    return (parts.length === 2 ? `${parts[1]} ${parts[0]}` : parts.join(" ")).replace(/\s+/gu, " ");
  };
  return key(displayed) === key(requested);
}

/** 0..1 confidence plus which tier produced it. */
export const NameMatchResultSchema = z.strictObject({
  score: z.number().min(0).max(1),
  reason: z.enum(["exact", "token-set", "fuzzy", "none"]),
});
export type NameMatchResult = z.infer<typeof NameMatchResultSchema>;

function tokenizeName(value: string): string[] {
  return normalizeName(value).match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
}

// Two distinct tokens per name prevent spurious token-set matches.
export function scoreNameMatch(a: string, b: string): NameMatchResult {
  const at = tokenizeName(a);
  const bt = tokenizeName(b);
  if (at.length === 0 || bt.length === 0) return { score: 0, reason: "none" };

  const aSorted = [...at].sort().join(" ");
  const bSorted = [...bt].sort().join(" ");
  if (aSorted === bSorted) return { score: 1.0, reason: "exact" };

  const aSet = new Set(at);
  const bSet = new Set(bt);
  const inter = [...aSet].filter((token) => bSet.has(token));
  if (aSet.size >= 2 && bSet.size >= 2 && inter.length / Math.min(aSet.size, bSet.size) >= 0.8) {
    return { score: 0.9, reason: "token-set" };
  }

  const d = levenshteinDistance(at.join(" "), bt.join(" "));
  if (d <= 2) return { score: 0.7, reason: "fuzzy" };

  return { score: 0, reason: "none" };
}

/** Max per-token Levenshtein distance still counted as a spelling variant. */
const TOKEN_VARIANT_MAX = 2;

/** Three-way name comparison with one-to-one token matches, independent of name order. */
export const NameSimilarityTierSchema = z.enum(["same", "similar", "different"]);
export type NameSimilarityTier = z.infer<typeof NameSimilarityTierSchema>;

export function classifyNameSimilarity(a: string, b: string): NameSimilarityTier {
  const at = tokenizeName(a);
  const bt = tokenizeName(b);
  if (at.length === 0 || bt.length === 0) return "different";

  const [small, large] = at.length <= bt.length ? [at, bt] : [bt, at];
  const exactTokens = [...large];
  const allExact = small.every(token => {
    const index = exactTokens.indexOf(token);
    if (index === -1) return false;
    exactTokens.splice(index, 1);
    return true;
  });
  if (allExact) return "same";

  const matchedTokens = new Map<number, string>();
  function matchToken(token: string, visited: Set<number>): boolean {
    for (const [index, candidate] of large.entries()) {
      if (visited.has(index) || levenshteinDistance(token, candidate) > TOKEN_VARIANT_MAX) continue;
      visited.add(index);
      // Move the previous match if it can use another occurrence.
      const previous = matchedTokens.get(index);
      if (previous !== undefined && !matchToken(previous, visited)) continue;
      matchedTokens.set(index, token);
      return true;
    }
    return false;
  }

  return small.every(token => matchToken(token, new Set())) ? "similar" : "different";
}
