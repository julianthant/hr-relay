import { z } from "zod";
import { matchCanonicalField } from "../../models/fields/field-match.js";
import { normalizeHeader } from "../../models/fields/header.js";

export const HeaderCandidateSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  cells: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  signals: z.strictObject({
    density: z.number().min(0).max(1),
    textShaped: z.number().min(0).max(1),
    distinct: z.number().min(0).max(1),
    widthMatch: z.number().min(0).max(1),
    soleUse: z.number().min(0).max(1),
    aliasHits: z.number().int().nonnegative(),
  }),
});
export type HeaderCandidate = z.infer<typeof HeaderCandidateSchema>;

export const ServedHeaderCandidateSchema = HeaderCandidateSchema.omit({ signals: true });

export const HeaderDiscoverySchema = z.strictObject({
  headerRowIndex: z.number().int().nonnegative().nullable(),
  candidates: z.array(HeaderCandidateSchema),
  reason: z.enum(["preselected", "no-confident-candidate", "ambiguous-candidates", "no-rows"]),
});
export type HeaderDiscovery = z.infer<typeof HeaderDiscoverySchema>;

export const HEADER_SCAN_DEPTH = 20;
export const HEADER_PRESELECT_FLOOR = 0.7;
export const HEADER_PRESELECT_MARGIN = 0.1;

function isBlank(cell: string): boolean {
  return cell.trim().length === 0;
}

function looksLikeData(cell: string): boolean {
  const trimmed = cell.trim();
  if (trimmed.length === 0) return false;
  return /^[-+]?\$?\d[\d,]*(?:\.\d+)?%?$/.test(trimmed)
    || /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(trimmed);
}

function modalWidth(rows: readonly (readonly string[])[]): number {
  const counts = new Map<number, number>();
  for (const row of rows) {
    const width = row.filter((cell) => !isBlank(cell)).length;
    if (width === 0) continue;
    counts.set(width, (counts.get(width) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = 0;
  for (const [width, count] of counts) {
    if (count > bestCount || (count === bestCount && width > best)) {
      best = width;
      bestCount = count;
    }
  }
  return best;
}

function rowsContainingValue(rows: readonly (readonly string[])[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (const cell of row) {
      const key = normalizeHeader(cell);
      if (key.length === 0 || seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

export function rankHeaderRows(
  rows: readonly (readonly string[])[],
  knownAliases?: ReadonlySet<string>,
): HeaderDiscovery {
  const nonEmptyRows = rows.filter((row) => row.some((cell) => !isBlank(cell)));
  if (nonEmptyRows.length === 0) return { headerRowIndex: null, candidates: [], reason: "no-rows" };

  const candidates: HeaderCandidate[] = [];
  const depth = Math.min(HEADER_SCAN_DEPTH, rows.length);
  const rowsWithValue = rowsContainingValue(rows);

  for (let rowIndex = 0; rowIndex < depth; rowIndex += 1) {
    const cells = rows[rowIndex];
    const filled = cells.filter((cell) => !isBlank(cell));
    const below = rows.slice(rowIndex + 1);
    const dataBelow = below.filter((row) => row.some((cell) => !isBlank(cell)));
    if (filled.length === 0 || dataBelow.length === 0) continue;

    const width = Math.max(cells.length, 1);
    const density = filled.length / width;
    const textShaped = filled.filter((cell) => !looksLikeData(cell)).length / filled.length;
    const distinct = new Set(filled.map((cell) => normalizeHeader(cell))).size / filled.length;
    const beneathWidth = modalWidth(dataBelow);
    const widthMatch = beneathWidth === 0
      ? 0
      : filled.length >= beneathWidth
        ? 1
        : filled.length / beneathWidth;
    const soleUse = filled.filter((cell) => rowsWithValue.get(normalizeHeader(cell)) === 1).length
      / filled.length;
    const aliasHits = knownAliases === undefined
      ? filled.filter((cell) => matchCanonicalField(cell) !== undefined).length
      : filled.filter((cell) => knownAliases.has(normalizeHeader(cell))).length;

    const structural = density * 0.15 + textShaped * 0.2 + distinct * 0.15
      + widthMatch * 0.2 + soleUse * 0.3;
    const aliasBonus = Math.min(0.15, (aliasHits / filled.length) * 0.15);
    candidates.push({
      rowIndex,
      cells: [...cells],
      confidence: Math.min(1, Math.round((structural * 0.85 + aliasBonus) * 1000) / 1000),
      signals: { density, textShaped, distinct, widthMatch, soleUse, aliasHits },
    });
  }

  return selectHeader(candidates);
}

function selectHeader(candidates: HeaderCandidate[]): HeaderDiscovery {
  if (candidates.length === 0) return { headerRowIndex: null, candidates: [], reason: "no-rows" };

  candidates.sort((left, right) =>
    right.confidence - left.confidence || left.rowIndex - right.rowIndex);
  const [best, runnerUp] = candidates;
  if (best.confidence < HEADER_PRESELECT_FLOOR) {
    return { headerRowIndex: null, candidates, reason: "no-confident-candidate" };
  }
  if (runnerUp !== undefined && best.confidence - runnerUp.confidence < HEADER_PRESELECT_MARGIN) {
    return { headerRowIndex: null, candidates, reason: "ambiguous-candidates" };
  }
  return { headerRowIndex: best.rowIndex, candidates, reason: "preselected" };
}
