import { z } from "zod";
import {
  ActorIdSchema,
  EvidenceRefSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ObservationIdSchema,
  PageStateIdSchema,
  PositiveIntSchema,
  WriteIntentIdSchema,
} from "../identity/ids.js";
import type { Clock } from "../time/clock.js";
import {
  AbsentEvidenceSchema,
  NegativeSettlementPolicySchema,
  probeVerdictSchema,
} from "./write-safety-primitives.js";

const PresentProofReferenceSchema = z.strictObject({
  proofSchemaHash: FingerprintSchema,
  proofFingerprint: FingerprintSchema,
  evidenceRef: EvidenceRefSchema,
});

export const RecoveryProbeVerdictSchema = probeVerdictSchema(PresentProofReferenceSchema);

export const NegativeSettlementEvaluationInputSchema = z.strictObject({
  writeIntentId: WriteIntentIdSchema,
  generation: PositiveIntSchema,
  idempotencyKeyDigest: FingerprintSchema,
  authoritativeSource: ObservationIdSchema,
  authoritativeSourceState: PageStateIdSchema,
  queryDigest: FingerprintSchema,
  fencedAt: IsoInstantSchema,
  policy: NegativeSettlementPolicySchema,
  verdicts: z.array(RecoveryProbeVerdictSchema),
});

const SafeToRetrySettlementSchema = z.strictObject({
  state: z.literal("safe-to-retry"),
  writeIntentId: WriteIntentIdSchema,
  generation: PositiveIntSchema,
  decidedAt: IsoInstantSchema,
  evidence: z.array(AbsentEvidenceSchema).min(2).max(3),
});

export const OperatorAbsenceResolutionSchema = z.strictObject({
  state: z.literal("operator-confirmed-absent"),
  writeIntentId: WriteIntentIdSchema,
  generation: PositiveIntSchema,
  operator: ActorIdSchema,
  confirmedAt: IsoInstantSchema,
  evidence: AbsentEvidenceSchema.optional(),
});

export const WriteRetrySettlementSchema = z.discriminatedUnion("state", [
  SafeToRetrySettlementSchema,
  OperatorAbsenceResolutionSchema,
]);

export const NegativeSettlementDecisionSchema = z.discriminatedUnion("state", [
  SafeToRetrySettlementSchema,
  z.strictObject({
    state: z.literal("wait"),
    writeIntentId: WriteIntentIdSchema,
    generation: PositiveIntSchema,
    decidedAt: IsoInstantSchema,
    notBefore: IsoInstantSchema,
    observationsNeeded: PositiveIntSchema,
  }),
  z.strictObject({
    state: z.literal("parked"),
    writeIntentId: WriteIntentIdSchema,
    generation: PositiveIntSchema,
    decidedAt: IsoInstantSchema,
    code: z.enum(["unprovable", "operator-only", "present", "ambiguous", "unknown", "inconsistent-evidence"]),
    reason: z.string().min(1),
  }),
]);

function decisionBase(
  input: z.infer<typeof NegativeSettlementEvaluationInputSchema>,
  clock: Clock,
) {
  return {
    writeIntentId: input.writeIntentId,
    generation: input.generation,
    decidedAt: IsoInstantSchema.parse(clock.now().toISOString()),
  };
}

function checkObservations(
  parsed: z.infer<typeof NegativeSettlementEvaluationInputSchema>,
  base: ReturnType<typeof decisionBase>,
  clock: Clock,
) {
  for (const verdict of parsed.verdicts) {
    if (verdict.state === "present") {
      return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "present", reason: "the recovery probe found a present transaction; negative settlement cannot authorize retry" });
    }
    if (verdict.state === "ambiguous") {
      return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "ambiguous", reason: `the recovery probe found ${verdict.matches} matches` });
    }
    if (verdict.state === "unknown") {
      return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "unknown", reason: verdict.reason });
    }
  }

  const absences = parsed.verdicts.map((verdict) => verdict.state === "absent" ? verdict.evidence : undefined)
    .filter((evidence): evidence is z.infer<typeof AbsentEvidenceSchema> => evidence !== undefined);
  if (absences.some((evidence) => (
    evidence.idempotencyKeyDigest !== parsed.idempotencyKeyDigest
    || evidence.queryDigest !== parsed.queryDigest
    || evidence.source !== parsed.authoritativeSource
    || evidence.sourceState !== parsed.authoritativeSourceState
  ))) {
    return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "inconsistent-evidence", reason: "negative evidence does not bind the exact fenced key, query, authoritative source, and source state" });
  }
  if (absences.some(({ observedAt }) => Date.parse(observedAt) > clock.nowMs())) {
    return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "inconsistent-evidence", reason: "negative evidence claims an observation after the settlement decision time" });
  }
  for (let index = 1; index < absences.length; index += 1) {
    if (Date.parse(absences[index].observedAt) < Date.parse(absences[index - 1].observedAt)) {
      return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "inconsistent-evidence", reason: "negative evidence is not in observation order" });
    }
  }

  return absences;
}

export function evaluateNegativeSettlement(
  input: unknown,
  clock: Clock,
): z.infer<typeof NegativeSettlementDecisionSchema> {
  const parsed = NegativeSettlementEvaluationInputSchema.parse(input);
  const base = decisionBase(parsed, clock);
  if (parsed.policy.kind !== "stabilized") {
    return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: parsed.policy.kind, reason: parsed.policy.reason });
  }

  const observations = checkObservations(parsed, base, clock);
  if (!Array.isArray(observations)) return observations;
  const absences = observations;
  const earliestQualifiedMs = Date.parse(parsed.fencedAt) + parsed.policy.minSinceFenceMs;
  const qualifying = absences.filter(({ observedAt }) => Date.parse(observedAt) >= earliestQualifiedMs);
  if (new Set(qualifying.map(({ evidenceRef }) => evidenceRef)).size !== qualifying.length) {
    return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "inconsistent-evidence", reason: "negative settlement requires distinct qualifying observation evidence" });
  }
  const first = qualifying[0];
  if (first !== undefined && qualifying.some((evidence) => (
    evidence.queryDigest !== first.queryDigest
    || evidence.source !== first.source
    || evidence.sourceState !== first.sourceState
  ))) {
    return NegativeSettlementDecisionSchema.parse({ ...base, state: "parked", code: "inconsistent-evidence", reason: "negative evidence disagrees on query, source, or source state" });
  }

  const selected: z.infer<typeof AbsentEvidenceSchema>[] = [];
  for (const evidence of qualifying) {
    const prior = selected.at(-1);
    if (prior === undefined || Date.parse(evidence.observedAt) - Date.parse(prior.observedAt) >= parsed.policy.minBetweenReadsMs) {
      selected.push(evidence);
    }
  }
  if (selected.length >= parsed.policy.consistentReads) {
    return NegativeSettlementDecisionSchema.parse({
      ...base,
      state: "safe-to-retry",
      evidence: selected.slice(0, parsed.policy.consistentReads),
    });
  }

  const lastSelected = selected.at(-1);
  const nextEvidenceMs = lastSelected === undefined
    ? earliestQualifiedMs
    : Date.parse(lastSelected.observedAt) + parsed.policy.minBetweenReadsMs;
  return NegativeSettlementDecisionSchema.parse({
    ...base,
    state: "wait",
    notBefore: IsoInstantSchema.parse(new Date(Math.max(clock.nowMs(), nextEvidenceMs)).toISOString()),
    observationsNeeded: parsed.policy.consistentReads - selected.length,
  });
}
