import { open, privateHr as ocrPrivateLeaves } from "./row-builders.js";
import type { EvidenceValueScope } from "../../evidence-classification.js";

export function contactSetLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}emplId`, `${prefix}displayedName`, `${prefix}rows`),
    ...open(scope, ...["pageStateId", "observation", "viewAll", "rowCount", "observedAt"].map(path => `${prefix}${path}`))];
}
function contactAddressLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...open(scope, `${prefix}kind`), ...ocrPrivateLeaves(scope,
    ...["address1", "address2", "city", "state", "postalCode", "country"].map(path => `${prefix}fields.${path}`))];
}
export function contactInputLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}emplId`, `${prefix}expectedName`,
    ...["name", "relationship", "primary", "cellPhone", "homePhone", "workPhone"].map(path => `${prefix}contact.${path}`)),
    ...contactAddressLeaves(scope, `${prefix}contact.address.`)];
}
function contactEffectLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, ...["name", "relationship", "primary", "phone"].map(path => `${prefix}${path}`)),
    ...contactAddressLeaves(scope, `${prefix}address.`)];
}
function contactPlanLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...open(scope, `${prefix}state`, `${prefix}rowIndex`, `${prefix}demotion`, `${prefix}demotion.rowIndex`, `${prefix}target.kind`, `${prefix}target.rowIndex`),
    ...ocrPrivateLeaves(scope, `${prefix}setFingerprint`), ...contactSetLeaves(scope, `${prefix}before.`),
    ...contactEffectLeaves(scope, `${prefix}effect.`), ...contactEffectLeaves(scope, `${prefix}demotion.effect.`)];
}
export function contactProofLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...open(scope, `${prefix}kind`, `${prefix}source`), ...ocrPrivateLeaves(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...contactEffectLeaves(scope, `${prefix}effect.`), ...contactSetLeaves(scope, `${prefix}contacts.`)];
}
export function contactPlannedOutputLeaves(scope: EvidenceValueScope): unknown[] {
  return [...contactInputLeaves(scope, "target."), ...contactPlanLeaves(scope, "target.plan."), ...ocrPrivateLeaves(scope, "changes", "demotionLine", "contactLine")];
}
