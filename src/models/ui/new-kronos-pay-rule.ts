import { z } from "zod";
import { EidSchema, FingerprintSchema, IsoInstantSchema, ObservationIdSchema, PageStateIdSchema, type ObservationId } from "../../rules/identity/ids.js";
import { swapPayRule } from "../../rules/kronos/pay-rule-code.js";
import type { MutationCapability } from "./driver.js";

export const PAY_RULE_EFFECTIVE_DATE = "2026-07-01";
export const PEOPLE_DISPLAYED_EID = ObservationIdSchema.parse("new-kronos.people.displayed-eid");
export const PAY_RULE_READY = PageStateIdSchema.parse("new-kronos.people.pay-rule-ready");
export const PAY_RULE_STAGED = PageStateIdSchema.parse("new-kronos.people.pay-rule-staged");

export const PayRuleTargetSchema = z.strictObject({
  emplId: EidSchema,
  effectiveDate: z.literal(PAY_RULE_EFFECTIVE_DATE),
  currentPayRule: z.string().min(1),
  newPayRule: z.string().min(1),
}).refine(target => swapPayRule(target.currentPayRule) === target.newPayRule, "Only a single CT or OT segment may change");
export type PayRuleTarget = z.output<typeof PayRuleTargetSchema>;

export const ReviewedPayRuleSchema = PayRuleTargetSchema.safeExtend({ historyDigest: FingerprintSchema });
export type ReviewedPayRule = z.output<typeof ReviewedPayRuleSchema>;

export const PayRuleReadSchema = z.strictObject({
  emplId: EidSchema, observedAt: IsoInstantSchema,
  assignment: z.strictObject({ start: z.iso.date(), end: z.iso.date() }),
  rows: z.array(z.strictObject({ code: z.string().trim().min(1), effectiveDate: z.iso.date() })).min(1),
});
export type PayRuleRead = z.output<typeof PayRuleReadSchema>;

export const PayRuleProofSchema = z.strictObject({
  kind: z.literal("new-kronos-pay-rule"), emplId: EidSchema, effectiveDate: z.literal(PAY_RULE_EFFECTIVE_DATE),
  presentAtReview: z.boolean(), payRule: z.string().refine(code => swapPayRule(code) !== undefined), source: z.literal("people-reload"),
});
export type PayRuleProof = z.output<typeof PayRuleProofSchema>;

export function matchesPayRuleReceipt(target: PayRuleTarget, receipt: PayRuleProof): boolean {
  return target.emplId === receipt.emplId && target.effectiveDate === receipt.effectiveDate && target.newPayRule === receipt.payRule;
}

export const PayRuleDriverSchema = z.strictObject({
  read: z.custom<(id: ObservationId) => Promise<string>>(value => typeof value === "function"),
  readPayRules: z.custom<(target: PayRuleTarget) => Promise<PayRuleRead>>(value => typeof value === "function"),
  stagePayRule: z.custom<(target: ReviewedPayRule) => Promise<ReviewedPayRule>>(value => typeof value === "function"),
  savePayRule: z.custom<(target: ReviewedPayRule, capability: MutationCapability) => Promise<void>>(value => typeof value === "function"),
});
