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

export const NameMatchResultSchema = z.strictObject({
  score: z.number().min(0).max(1),
  reason: z.enum(["exact", "token-set", "fuzzy", "none"]),
});
export type NameMatchResult = z.infer<typeof NameMatchResultSchema>;

function tokenizeName(value: string): string[] {
  return normalizeName(value).match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
}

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

const TOKEN_VARIANT_MAX = 2;

export const NameSimilarityTierSchema = z.enum(["same", "similar", "different"]);
type NameSimilarityTier = z.infer<typeof NameSimilarityTierSchema>;

function rosterTokens(value: string): string[] {
  const folded = normalizeName(value)
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "")
    .replace(/[‘’`´′＇ʹ]/gu, "'")
    .replace(/[\p{Pd}−]/gu, "-");
  const tokens: string[] = [];
  for (const word of folded.split(/[\p{Zs}\t\n\v\f\r\u0085\u2028\u2029,]+/u)) {
    if (!/\p{L}/u.test(word)) continue;
    const token = word.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}]+$/gu, "");
    if (!/^\p{L}[\p{L}\p{M}]*(?:['-]\p{L}[\p{L}\p{M}]*)*$/u.test(token)) return [];
    tokens.push(token);
  }
  return tokens.length >= 2 ? tokens : [];
}

function sameSplitSpelling(left: string[], right: string[]): boolean {
  const compound = left.length < right.length ? left : right;
  const separate = compound === left ? right : left;
  if (compound.length === separate.length || separate.some(token => token.includes("-"))) return false;
  return compound.join(" ").replaceAll("-", " ") === separate.join(" ");
}

export function classifyNameSimilarity(a: string, b: string, minimumTokens: 1 | 2 = 1): NameSimilarityTier {
  const tokens = minimumTokens === 1 ? tokenizeName : rosterTokens;
  const at = tokens(a);
  const bt = tokens(b);
  if (at.length < minimumTokens || bt.length < minimumTokens) return "different";

  if (minimumTokens === 2 && sameSplitSpelling(at, bt)) return "same";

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
      const previous = matchedTokens.get(index);
      if (previous !== undefined && !matchToken(previous, visited)) continue;
      matchedTokens.set(index, token);
      return true;
    }
    return false;
  }

  return small.every(token => matchToken(token, new Set())) ? "similar" : "different";
}
