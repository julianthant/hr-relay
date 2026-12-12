import { z } from "zod";
import { EidSchema, ItemIdSchema, StableRecordIdSchema } from "../identity/ids.js";
import { MatchConfidenceTierSchema, matchConfidenceTier } from "./match-confidence.js";
import { classifyNameSimilarity, scoreNameMatch } from "./name-match.js";

export const ROSTER_ACCEPT_THRESHOLD = 0.85;

export const RosterSubjectIdSchema = z.union([ItemIdSchema, StableRecordIdSchema]);
export type RosterSubjectId = z.infer<typeof RosterSubjectIdSchema>;

export const RosterMatchSubjectSchema = z.strictObject({
  subjectId: RosterSubjectIdSchema,
  name: z.string().min(1).optional(),
  eid: EidSchema.optional(),
});
export type RosterMatchSubject = z.infer<typeof RosterMatchSubjectSchema>;

export const RosterRowFactsSchema = z.strictObject({
  sourceRow: z.number().int().positive(),
  eid: EidSchema.nullable(),
  name: z.string().nullable(),
});
export type RosterRowFacts = z.infer<typeof RosterRowFactsSchema>;

export const RosterMismatchSchema = z.enum(["none", "name-eid-conflict", "no-match", "ambiguous"]);
export type RosterMismatch = z.infer<typeof RosterMismatchSchema>;

export const RosterSubjectMatchSchema = z.strictObject({
  subjectId: RosterSubjectIdSchema,
  matchedEid: EidSchema.nullable(),
  matchConfidence: z.number().min(0).max(1),
  tier: MatchConfidenceTierSchema,
  mismatch: RosterMismatchSchema,
});
export type RosterSubjectMatch = z.infer<typeof RosterSubjectMatchSchema>;

function verdict(
  subjectId: RosterSubjectId,
  matchedEid: z.infer<typeof EidSchema> | null,
  matchConfidence: number,
  mismatch: RosterMismatch,
): RosterSubjectMatch {
  return RosterSubjectMatchSchema.parse({
    subjectId,
    matchedEid,
    matchConfidence,
    tier: matchConfidenceTier(matchConfidence),
    mismatch,
  });
}

function matchEid(subject: RosterMatchSubject, roster: readonly RosterRowFacts[]) {
  if (subject.eid === undefined) return;
  const eidRows = roster.filter((row) => row.eid === subject.eid);
  if (eidRows.length === 0) return;
  if (subject.name === undefined) return verdict(subject.subjectId, subject.eid, 1.0, "none");
  let best: "same" | "similar" | "different" = "different";
  for (const row of eidRows) {
    if (row.name === null) continue;
    const tier = classifyNameSimilarity(subject.name, row.name);
    if (tier === "same") { best = "same"; break; }
    if (tier === "similar") best = "similar";
  }
  if (best === "same") return verdict(subject.subjectId, subject.eid, 1.0, "none");
  if (best === "similar") return verdict(subject.subjectId, subject.eid, 0.9, "none");
  return verdict(subject.subjectId, null, 0, "name-eid-conflict");
}

function matchOneSubject(
  subject: RosterMatchSubject,
  roster: readonly RosterRowFacts[],
): RosterSubjectMatch {
  const byEid = matchEid(subject, roster);
  if (byEid !== undefined) return byEid;
  if (subject.name === undefined) return verdict(subject.subjectId, null, 0, "no-match");
  const subjectName = subject.name;
  const scored = roster
    .filter((row): row is RosterRowFacts & { eid: z.infer<typeof EidSchema>; name: string } =>
      row.eid !== null && row.name !== null)
    .map((row) => ({ row, score: scoreNameMatch(subjectName, row.name).score }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  if (top === undefined || top.score < ROSTER_ACCEPT_THRESHOLD) {
    return verdict(subject.subjectId, null, top?.score ?? 0, "no-match");
  }

  const tiedEids = new Set(
    scored.filter((entry) => entry.score === top.score).map((entry) => entry.row.eid),
  );
  if (tiedEids.size > 1) return verdict(subject.subjectId, null, top.score, "ambiguous");

  if (subject.eid !== undefined && top.row.eid !== subject.eid) {
    return verdict(subject.subjectId, null, 0, "name-eid-conflict");
  }

  return verdict(subject.subjectId, top.row.eid, top.score, "none");
}

export function matchRosterSubjects(
  subjects: readonly RosterMatchSubject[],
  roster: readonly RosterRowFacts[],
): readonly RosterSubjectMatch[] {
  return subjects.map((subject) => matchOneSubject(subject, roster));
}
