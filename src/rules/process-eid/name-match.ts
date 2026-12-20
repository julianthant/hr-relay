import { levenshteinDistance } from "../matching/levenshtein.js";

const tokens = (value: string) => value.toLowerCase().replace(/[^a-z\s]/gu, " ").split(/\s+/u).filter(Boolean);

function assignToken(edges: number[][], token: number, owners: Map<number, number>, visited: Set<number>): boolean {
  for (const candidate of edges[token]) {
    if (visited.has(candidate)) continue;
    visited.add(candidate);
    const owner = owners.get(candidate);
    if (owner === undefined || assignToken(edges, owner, owners, visited)) {
      owners.set(candidate, token);
      return true;
    }
  }
  return false;
}

function coversTokens(distances: number[][], limit: number): boolean {
  const edges = distances.map(row => row.flatMap((distance, index) => distance <= limit ? [index] : []));
  const owners = new Map<number, number>();
  return edges.every((_, index) => assignToken(edges, index, owners, new Set()));
}

export function processEidNameTier(left: string, right: string): "same" | "similar" | "different" {
  const a = tokens(left);
  const b = tokens(right);
  if (a.length < 2 || b.length < 2) return "different";
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const distances = short.map(token => long.map(other => levenshteinDistance(token, other)));
  if (coversTokens(distances, 0)) return "same";
  return coversTokens(distances, 2) ? "similar" : "different";
}

export function processEidNameMatch(ucpathName: string, roster: { livedName: string; legalName?: string }) {
  const lived = processEidNameTier(ucpathName, roster.livedName);
  const legal = processEidNameTier(ucpathName, roster.legalName ?? "");
  const rank = { same: 2, similar: 1, different: 0 };
  if (rank[legal] > rank[lived]) return { tier: legal, matchedAgainst: "legal" as const };
  return { tier: lived, matchedAgainst: lived === "different" ? "none" as const : "lived" as const };
}
