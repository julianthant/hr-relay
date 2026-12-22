import type { EvidenceValueScope } from "../../evidence-classification.js";
import { open, privateHr as ocrPrivateLeaves } from "./row-builders.js";

export function approvedOcrReferenceLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}snapshotId`, `${prefix}sourceRunId`, `${prefix}digest`), ...open(scope, `${prefix}revision`)];
}
export function approvedOcrRecordLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}recordId`, `${prefix}assertedEid`, `${prefix}fields.answers`, `${prefix}fields.blockingPaths`, `${prefix}fields.answersFingerprint`,
    `${prefix}provenance.commandId`, `${prefix}provenance.createdAt`, `${prefix}provenance.pages`,
    ...["kind", "fields.address1", "fields.address2", "fields.city", "fields.state", "fields.postalCode", "fields.country"].map(path => `${prefix}contactAddress.${path}`)),
    ...open(scope, `${prefix}discarded`, `${prefix}provenance.kind`)];
}
