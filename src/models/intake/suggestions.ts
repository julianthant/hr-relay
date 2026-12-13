import { z } from "zod";
import {
  IntakeTargetFieldIdSchema,
  SourceColumnIdSchema,
  WorkflowIdSchema,
  type IntakeTargetFieldId,
} from "../../rules/identity/ids.js";
import { CANONICAL_FIELDS } from "../fields/registry.js";
import { normalizeHeader } from "../fields/header.js";
import { isCellCoercionError, type CellLocation } from "../fields/cell-coercion.js";
import type { DetectedColumn } from "./mapping.js";
import type { IntakeProjection } from "./projection.js";

export const SuggestionSchema = z.strictObject({
  targetFieldId: IntakeTargetFieldIdSchema,
  sourceColumnId: SourceColumnIdSchema,
  score: z.number().min(0).max(1),
  why: z.array(z.enum(["alias-exact", "label-exact", "token-overlap", "samples-parse"])).min(1),
  ambiguous: z.boolean(),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

const SUGGESTION_FLOOR = 0.35;
const AMBIGUITY_EPSILON = 0.05;

function tokens(value: string): Set<string> {
  return new Set(normalizeHeader(value).split(/[^a-z0-9]+/).filter(Boolean));
}

function tokenOverlap(left: string, right: string): number {
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / new Set([...a, ...b]).size;
}

function sampleAgreement(
  canonicalFieldId: keyof typeof CANONICAL_FIELDS,
  column: DetectedColumn,
  location: CellLocation,
): number | null {
  const field = CANONICAL_FIELDS[canonicalFieldId];
  const candidates = column.samples.filter((sample) => sample.trim().length > 0);
  if (candidates.length === 0) return null;
  let parsed = 0;
  for (const sample of candidates) {
    try {
      field.schema.parse(field.coerce(sample, location));
      parsed += 1;
    } catch (error) {
      if (!isCellCoercionError(error) && !(error instanceof z.ZodError)) throw error;
    }
  }
  return parsed / candidates.length;
}

function headerScore(canonicalFieldId: keyof typeof CANONICAL_FIELDS, column: DetectedColumn): {
  score: number;
  why: Suggestion["why"][number][];
} {
  const field = CANONICAL_FIELDS[canonicalFieldId];
  const normalized = column.normalizedHeader;
  if (field.aliases.some((alias) => normalizeHeader(alias) === normalized)) {
    return { score: 1, why: ["alias-exact"] };
  }
  if (normalizeHeader(field.label) === normalized) return { score: 0.95, why: ["label-exact"] };
  const best = Math.max(
    tokenOverlap(field.label, column.header),
    ...field.aliases.map((alias) => tokenOverlap(alias, column.header)),
  );
  return best > 0 ? { score: best * 0.8, why: ["token-overlap"] } : { score: 0, why: [] };
}

function suggestionScore(header: number, agreement: number | null): number {
  if (agreement === null) return header * 0.9;
  return agreement === 0 ? 0 : header * 0.7 + agreement * 0.3;
}

export function suggestBindings(args: {
  workflow: string;
  detected: readonly DetectedColumn[];
  projection: IntakeProjection;
  readAt: string;
}): Suggestion[] {
  const workflow = WorkflowIdSchema.parse(args.workflow);
  const out: Suggestion[] = [];

  for (const target of args.projection.targets) {
    const scored: { column: DetectedColumn; score: number; why: Suggestion["why"][number][] }[] = [];
    for (const column of args.detected) {
      const canonicalFieldId = target.canonicalFieldId;
      const header = headerScore(canonicalFieldId, column);
      const agreement = sampleAgreement(canonicalFieldId, column, {
        workflow,
        readAt: args.readAt,
        sourceRow: 1,
        header: column.header,
        targetFieldId: target.targetFieldId,
      });
      if (header.score === 0 && (agreement === null || agreement === 0)) continue;
      const score = suggestionScore(header.score, agreement);
      const why = agreement !== null && agreement > 0 ? [...header.why, "samples-parse" as const] : header.why;
      if (score >= SUGGESTION_FLOOR && why.length > 0) scored.push({ column, score, why });
    }

    scored.sort((left, right) => right.score - left.score);
    const runnerUp = scored[1]?.score ?? 0;
    for (const [index, entry] of scored.entries()) {
      out.push(SuggestionSchema.parse({
        targetFieldId: target.targetFieldId,
        sourceColumnId: entry.column.sourceColumnId,
        score: Math.min(1, Math.round(entry.score * 1000) / 1000),
        why: entry.why,
        ambiguous: index === 0 ? scored.length > 1 && entry.score - runnerUp <= AMBIGUITY_EPSILON : true,
      }));
    }
  }
  return out;
}

export function unambiguousTopSuggestions(
  suggestions: readonly Suggestion[],
): ReadonlyMap<IntakeTargetFieldId, Suggestion> {
  const best = new Map<IntakeTargetFieldId, Suggestion>();
  for (const suggestion of suggestions) {
    if (suggestion.ambiguous) continue;
    const held = best.get(suggestion.targetFieldId);
    if (held === undefined || suggestion.score > held.score) best.set(suggestion.targetFieldId, suggestion);
  }
  return best;
}
