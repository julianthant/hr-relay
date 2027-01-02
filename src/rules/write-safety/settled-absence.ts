import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { isCurrentWriteAttempt } from "./parked-resolution.js";
import type { AbsentEvidence, WriteAttemptRecord, WriteIntentRecord } from "./write-safety.js";

type SettledIntent = Extract<WriteIntentRecord, { status: "retryable" }>;

export function provedAbsentWriteAttempts(
  connection: { readWriteAttempt(id: string): WriteAttemptRecord | undefined }, writeIntents: readonly WriteIntentRecord[],
) {
  return writeIntents.flatMap(intent => intent.status === "retryable"
    && provesSettledAbsence(intent, connection.readWriteAttempt(intent.currentAttemptId)) ? [intent.currentAttemptId] : []);
}

export function provesSettledAbsence(intent: WriteIntentRecord, attempt: WriteAttemptRecord | undefined): boolean {
  if (intent.status !== "retryable" || attempt === undefined || !isCurrentWriteAttempt(intent, attempt)) return false;
  const { settlement } = intent;
  if (settlement.writeIntentId !== intent.writeIntentId || settlement.generation !== intent.generation) return false;
  return intent.resolution === undefined ? provesAutomaticAbsence(intent, attempt) : provesAnsweredAbsence(intent, attempt);
}

function provesAutomaticAbsence(intent: SettledIntent, { outcome }: WriteAttemptRecord): boolean {
  const { settlement } = intent;
  return settlement.state === "safe-to-retry" && outcome.state === "safe-to-retry"
    && canonicalJsonStringify(outcome.settlement) === canonicalJsonStringify(settlement)
    && bindsAbsence(intent, settlement.evidence, settlement.decidedAt);
}

function provesAnsweredAbsence(intent: SettledIntent, { outcome }: WriteAttemptRecord): boolean {
  const { settlement } = intent;
  return outcome.state === "parked" && settlement.state === "operator-confirmed-absent" && settlement.evidence !== undefined
    && bindsAbsence(intent, [settlement.evidence], settlement.confirmedAt);
}

function bindsAbsence(intent: SettledIntent, evidence: readonly AbsentEvidence[], decidedAt: string): boolean {
  return new Set(evidence.map(({ evidenceRef }) => evidenceRef)).size === evidence.length
    && evidence.every(({ idempotencyKeyDigest, queryDigest, source, sourceState, observedAt }) =>
      idempotencyKeyDigest === intent.idempotencyKeyDigest && queryDigest === evidence[0]?.queryDigest
      && source === evidence[0].source && sourceState === evidence[0].sourceState
      && Date.parse(observedAt) >= Date.parse(intent.fencedAt) && Date.parse(observedAt) <= Date.parse(decidedAt));
}
