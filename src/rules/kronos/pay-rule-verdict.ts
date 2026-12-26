import { payRuleKey, PayRuleVerdictSchema, type PayRuleVerdict } from "../../models/systems/new-kronos/match-pay-rule.js";
import { PAY_RULE_READY, PEOPLE_DISPLAYED_EID, type PayRuleRead, type PayRuleTarget, type ReviewedPayRule } from "../../models/ui/new-kronos-pay-rule.js";
import { FingerprintSchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { redactedEvidenceId } from "../redaction/redaction.js";
import { sha256Hex } from "../validation/sha256.js";
import { deriveIdempotencyKeyDigest } from "../write-safety/write-safety.js";

export function payRuleHistoryDigest(target: PayRuleTarget, rows: PayRuleRead["rows"]) {
  const { emplId, effectiveDate, currentPayRule, newPayRule } = target;
  const history = rows.toSorted((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ emplId, effectiveDate, currentPayRule, newPayRule, history })));
}

export function coversPayRuleDate(assignment: PayRuleRead["assignment"], date: string) {
  return assignment.start <= date && date <= assignment.end;
}

export function payRuleVerdict(target: ReviewedPayRule, read: PayRuleRead): PayRuleVerdict {
  const { emplId, observedAt, rows } = read;
  const { effectiveDate, currentPayRule, newPayRule } = target;
  const unknown = (reason: string) => PayRuleVerdictSchema.parse({ state: "unknown", reason, observedAt });
  if (emplId !== target.emplId) return unknown("The People editor shows a different employee");
  if (!coversPayRuleDate(read.assignment, effectiveDate)) return unknown("The People assignment does not cover the effective date");
  const queryDigest = sha256Hex(["new-kronos:pay-rule:v1", emplId, effectiveDate, currentPayRule, newPayRule].join("\0"));
  const evidence = (index: number) => `observation:${redactedEvidenceId("new-kronos-pay-rule", [queryDigest, observedAt, String(index)])}`;
  const dated = rows.filter(row => row.effectiveDate === effectiveDate);
  if (dated.length > 1) return PayRuleVerdictSchema.parse({
    state: "ambiguous", matches: dated.length, observedAt, queryDigest, evidence: dated.map((_, index) => evidence(index)),
  });
  const history = rows.filter(row => row.effectiveDate < effectiveDate);
  const latest = history.toSorted((a, b) => b.effectiveDate.localeCompare(a.effectiveDate))[0];
  if (latest === undefined || latest.code !== currentPayRule
    || rows.some(row => row.effectiveDate > effectiveDate)
    || new Set(history.map(row => row.effectiveDate)).size !== history.length) {
    return unknown("The current pay rule or its effective date disagrees with the roster");
  }
  const unchanged = target.historyDigest === payRuleHistoryDigest(target, rows);
  if (!unchanged && target.historyDigest !== payRuleHistoryDigest(target, history)) {
    return unknown("The original People history changed. Review the dated rows before resolving this write.");
  }
  if (dated[0] !== undefined) {
    if (dated[0].code !== newPayRule) return unknown("A different rule has the same effective date");
    return PayRuleVerdictSchema.parse({ state: "present", proof: {
      kind: "new-kronos-pay-rule", emplId, effectiveDate: dated[0].effectiveDate, payRule: dated[0].code, source: "people-reload", presentAtReview: unchanged,
    } });
  }
  return PayRuleVerdictSchema.parse({ state: "absent", evidence: {
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("new-kronos", payRuleKey(target)), queryDigest,
    source: PEOPLE_DISPLAYED_EID, sourceState: PAY_RULE_READY, observedAt, evidenceRef: evidence(0),
  } });
}
