import { deepFreeze } from "../../../rules/validation/immutability.js";
import { gateResult, open, population, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

function ocrPrivateLeaves(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map(path => ({ scope, path, classification: "sensitive-hr", transform: "drop" }));
}

function ocrArtifactLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}id`, `${prefix}sha256`), ...open(scope, `${prefix}bytes`, `${prefix}mediaType`)];
}

function ocrManifestHeadLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrArtifactLeaves(scope, `${prefix}document.`), ...open(scope, `${prefix}pageCount`),
    ...ocrPrivateLeaves(scope, `${prefix}fingerprint`)];
}

function ocrManifestLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrManifestHeadLeaves(scope, prefix), ...ocrPrivateLeaves(scope, `${prefix}pages`)];
}

function ocrPageInputLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [
    ...ocrArtifactLeaves(scope, `${prefix}document.`),
    ...ocrArtifactLeaves(scope, `${prefix}image.`),
    ...open(scope, `${prefix}formType`, `${prefix}sourcePage`),
    ...ocrPrivateLeaves(scope, `${prefix}manifestFingerprint`, `${prefix}readingId`),
  ];
}

function ocrExtractionLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [
    ...open(scope, ...["formType", "sourcePage", "pageKind", "readAt", "source.kind"].map(path => `${prefix}${path}`)),
    ...ocrPrivateLeaves(scope, ...["pageFingerprint", "sourceSha256", "source.actorId", "source.providerId", "source.modelId", "source.agentId", "source.invocation",
      "record", "record.answers", "record.answersFingerprint"].map(path => `${prefix}${path}`)),
    ...population(scope, `${prefix}record.blockingPaths`),
  ];
}

function ocrPageReadingLeaves(scope: EvidenceValueScope): unknown[] {
  return [
    ...ocrPageInputLeaves(scope, "input."),
    ...ocrPrivateLeaves(scope, "extractionId"),
    ...ocrExtractionLeaves(scope, "extraction."),
  ];
}

function ocrRosterLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrRosterReferenceLeaves(scope, prefix), ...ocrPrivateLeaves(scope, `${prefix}rows`)];
}

function ocrRosterReferenceLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [
    ...ocrPrivateLeaves(scope, prefix.slice(0, -1), `${prefix}workbookId`, `${prefix}referenceDigest`),
    ...ocrArtifactLeaves(scope, `${prefix}artifact.`),
    ...open(scope, `${prefix}readAt`, `${prefix}workbookType`, `${prefix}workbookVersion`),
  ];
}

function ocrReviewCheckpointLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [
    ...ocrManifestLeaves(scope, `${prefix}accounting.manifest.`),
    ...ocrRosterReferenceLeaves(scope, `${prefix}roster.`),
    ...open(scope, ...["formType", "accounting.formType", "accounting.manualEntry", "pages", "grouping.formType",
      "grouping.unidentified", "grouping.otherForms", "grouping.dataless"].map(path => `${prefix}${path}`)),
    ...ocrPrivateLeaves(scope, ...["sourceRunId", "accounting.readingId", "accounting.outcomes",
      "grouping.subjects", "records"].map(path => `${prefix}${path}`)),
  ];
}

function ocrResultLeaves(scope: EvidenceValueScope): unknown[] {
  return [...ocrReviewCheckpointLeaves(scope, "review."), ...ocrPrivateLeaves(scope, "identities")];
}

function approvedOcrReferenceLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}snapshotId`, `${prefix}sourceRunId`, `${prefix}digest`), ...open(scope, `${prefix}revision`)];
}
function approvedOcrSnapshotLeaves(scope: EvidenceValueScope): unknown[] {
  return [...ocrPrivateLeaves(scope, "snapshot.snapshotId", "snapshot.sourceRunId", "snapshot.reviewDigest", "snapshot.selectedRecordIds", "snapshot.records"),
    ...open(scope, "snapshot.revision", "snapshot.approvedBy", "snapshot.approvedAt")];
}
function approvedOcrRecordLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}recordId`, `${prefix}assertedEid`, `${prefix}fields.answers`, `${prefix}fields.blockingPaths`, `${prefix}fields.answersFingerprint`,
    `${prefix}provenance.commandId`, `${prefix}provenance.createdAt`, `${prefix}provenance.pages`),
    ...open(scope, `${prefix}discarded`, `${prefix}provenance.kind`)];
}
function contactSetLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...ocrPrivateLeaves(scope, `${prefix}emplId`, `${prefix}displayedName`, `${prefix}rows`),
    ...open(scope, ...["pageStateId", "observation", "viewAll", "rowCount", "observedAt"].map(path => `${prefix}${path}`))];
}
function contactAddressLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...open(scope, `${prefix}kind`), ...ocrPrivateLeaves(scope,
    ...["address1", "address2", "city", "state", "postalCode", "country"].map(path => `${prefix}fields.${path}`))];
}
function contactInputLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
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
function contactProofLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  return [...open(scope, `${prefix}kind`, `${prefix}source`), ...ocrPrivateLeaves(scope, `${prefix}emplId`, `${prefix}displayedName`),
    ...contactEffectLeaves(scope, `${prefix}effect.`), ...contactSetLeaves(scope, `${prefix}contacts.`)];
}
function contactPlannedOutputLeaves(scope: EvidenceValueScope): unknown[] {
  return [...contactInputLeaves(scope, "target."), ...contactPlanLeaves(scope, "target.plan."), ...ocrPrivateLeaves(scope, "changes", "demotionLine", "contactLine")];
}

function i9ReferenceLeaves(scope: EvidenceValueScope): unknown[] {
  return ocrPrivateLeaves(scope, "referenceSources",
    ...["typeId", "libraryId", "versionId", "keys", "fields"].map(path => `reference.request.${path}`),
    ...["libraryId", "version", "versionId", "versionName", "worksheets", "rows", "type.id", "type.name", "type.keyFieldId", "type.fields", "type.defaultWorkbookId"]
      .map(path => `reference.snapshot.${path}`));
}

export const ocrAndIntakeRows: readonly unknown[] = deepFreeze([
  ...approvedOcrRecordLeaves(taskOutput("ocr/read-approved-record"), "record."),
  ...approvedOcrSnapshotLeaves(taskOutput("ocr/read-approved-snapshot")),
  ...approvedOcrSnapshotLeaves(workflowResult("emergency-contact-read-document")),
  ...contactInputLeaves(taskOutput("workflow:emergency-contact-member/read-approved-contact"), ""),
  ...contactPlannedOutputLeaves(taskOutput("workflow:emergency-contact-member/read-contact-plan")),
  ...["ucpath/read-emergency-contacts", "ucpath/stage-emergency-contact"].flatMap(id => contactSetLeaves(taskOutput(id), "contacts.")),
  ...["ucpath/match-emergency-contact-plan", "ucpath/verify-emergency-contact-plan"].flatMap(id => [
    ...open(taskOutput(id), "state", "observedAt", "matches", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
    ...ocrPrivateLeaves(taskOutput(id), "reason", "queryDigest", "evidence", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
    ...contactProofLeaves(taskOutput(id), "proof."),
  ]),
  ...open(taskOutput("ucpath/stage-emergency-contact"), "stagedPageState"),
  ...contactProofLeaves(taskOutput("ucpath/save-emergency-contact"), "proof."),
  ...contactProofLeaves(writeProof("ucpath/save-emergency-contact"), ""),
  ...["emergency-contact-member", "emergency-contact-member-contact-plan", "emergency-contact-member-contact-preview", "emergency-contact-member-onbase-filing", "emergency-contact-member-reference-check"].flatMap(id => [
    ...approvedOcrReferenceLeaves(workflowInput(id), "approval."), ...approvedOcrRecordLeaves(workflowInput(id), "record."),
    ...ocrArtifactLeaves(workflowInput(id), "document."), ...open(workflowInput(id), "sourcePage", "onbaseFiling"),
  ]),
  ...["emergency-contact-member", "emergency-contact-member-contact-preview", "emergency-contact-member-onbase-filing"].flatMap(id => [
    ...open(workflowResult(id), "disposition", "step"), ...contactProofLeaves(workflowResult(id), "proof."),
  ]),
  ...["emergency-contact-member-contact-plan", "emergency-contact-member-reference-check"].flatMap(id => contactPlannedOutputLeaves(workflowResult(id))),
  ...["emergency-contact", "emergency-contact-read-document", "emergency-contact-members"].flatMap(id => [
    ...ocrArtifactLeaves(workflowInput(id), "document."), ...ocrRosterLeaves(workflowInput(id), "roster."),
    ...open(workflowInput(id), "reading.kind", "onbaseFiling", "extractWithOcr", "rosterChoice"), ...ocrPrivateLeaves(workflowInput(id), "fileName", "readingId", "reading.actorId", "reading.assertions"),
  ]),
  ...[workflowResult("emergency-contact"), workflowResult("emergency-contact-members"), taskOutput("workflow:emergency-contact/read-result")].flatMap(scope => [
    ...approvedOcrReferenceLeaves(scope, "approval."), ...ocrPrivateLeaves(scope, "members"),
  ]),
  ...["emergency-contact", "emergency-contact-members"].flatMap(id => open(workflowResult(id), "state", "reason")),
  ...ocrPrivateLeaves(taskOutput("workflow:i9-check-start/read-people"), "people"),
  ...open(taskOutput("workflow:i9-check-start/read-reference-conflicts"), "needsChoice"),
  ...["i9-check-start", "i9-check-start-roster-reference", "i9-check-start-retention", "ocr", "ocr-source-pages", "emergency-contact", "emergency-contact-read-document", "emergency-contact-members"].flatMap(id => [
    ...open(gateResult(id, "worksheet-row-choice"), "decision"), ...ocrPrivateLeaves(gateResult(id, "worksheet-row-choice"), "referenceDigest", "rows"),
  ]),
  ...ocrPrivateLeaves(taskOutput("workflow:i9-check-start/read-requests"), "people", "children"),
  ...i9ReferenceLeaves(taskOutput("workflow:i9-check-start/read-requests")),
  ...[taskOutput("workflow:i9-check-start/read-rows"), taskOutput("workflow:i9-check-start/read-publication"),
    workflowResult("i9-check-start"), workflowResult("i9-check-start-retention")].flatMap(scope => [
    ...open(scope, "personCount"), ...ocrPrivateLeaves(scope, "batchKey", "tracker.rows", "people"), ...i9ReferenceLeaves(scope),
  ]),
  ...[taskOutput("workflow:i9-check-start/read-publication"), workflowResult("i9-check-start"), workflowResult("i9-check-start-retention")]
    .flatMap(scope => [...ocrPrivateLeaves(scope, "workbook.libraryId", "workbook.operationId"), ...open(scope, "workbook.state", "workbook.version")]),
  ...["i9-check-start", "i9-check-start-retention"].flatMap(id => open(workflowResult(id), "workbook.step")),
  ...["i9-check-start", "i9-check-start-documents", "i9-check-start-roster-reference", "i9-check-start-retention"]
    .flatMap(id => open(workflowResult(id), "state", "reason")),
  ...["i9-check-start", "i9-check-start-documents", "i9-check-start-roster-reference", "i9-check-start-retention"].flatMap(id => [
    ...open(workflowInput(id), "asOf"), ...ocrPrivateLeaves(workflowInput(id), "documents", "reviewerName"),
  ]),
  ...ocrPrivateLeaves(workflowResult("i9-check-start-documents"), "people"),
  ...ocrPrivateLeaves(workflowResult("i9-check-start-roster-reference"), "people", "children"),
  ...i9ReferenceLeaves(workflowResult("i9-check-start-roster-reference")),
  ...open(taskOutput("ocr/read-approved-records"), "state", "code"),
  ...ocrPrivateLeaves(taskOutput("ocr/read-approved-records"), "sources"),
  ...open(taskOutput("workbooks/read-reference"), "state", "reference.snapshot.version", "reference.request.fields", "reference.snapshot.type.fields"),
  ...open(taskOutput("workbooks/read-worksheet-row-choice"), "choice.decision"),
  ...ocrPrivateLeaves(taskOutput("workbooks/read-worksheet-row-choice"), "choice", "choice.referenceDigest", "choice.rows"),
  ...population(taskOutput("workbooks/read-reference"), "reference.snapshot.rows", "reference.snapshot.worksheets"),
  ...ocrPrivateLeaves(taskOutput("workbooks/read-reference"), "referenceDigest", "sources", "reference.request.typeId", "reference.request.libraryId",
    "reference.request.versionId", "reference.request.keys", "reference.snapshot.libraryId", "reference.snapshot.versionId", "reference.snapshot.versionName",
    "reference.snapshot.type.id", "reference.snapshot.type.name", "reference.snapshot.type.keyFieldId", "reference.snapshot.type.defaultWorkbookId"),
  { scope: taskOutput("crm/search-document-records"), path: "records", classification: "direct-identifier", transform: "digest" },
  { scope: taskOutput("crm/read-idocs"), path: "people", classification: "direct-identifier", transform: "digest" },
  ...[taskOutput("workflow:crm-doc-download/read-document-rows"), workflowResult("crm-doc-download-reference")].flatMap(scope => [
    ...population(scope, "people"), ...open(scope, "state"),
    ...ocrPrivateLeaves(scope, "referenceDigest", "sourceDigests"),
  ]),
  ...[taskOutput("workflow:crm-doc-download/read-worksheet-archives"), workflowResult("crm-doc-download"), workflowResult("crm-doc-download-package-worksheets")].flatMap(scope => [
    ...population(scope, "worksheets", "collection.files"),
    ...open(scope, "worksheetCount", "personCount", "documentCount", "collection.artifact.bytes", "collection.artifact.mediaType"),
    ...["collection.artifact.id", "collection.artifact.sha256"].map(path => ({ scope, path, classification: "sensitive-hr", transform: "drop" })),
  ]),
  ...open(workflowResult("crm-doc-download"), "state", "step"),
  ...open(workflowResult("crm-doc-download-package-worksheets"), "state", "step"),
  { scope: workflowResult("crm-doc-download-search-records"), path: "records", classification: "direct-identifier", transform: "digest" },
  { scope: workflowResult("crm-doc-download-read-idocs"), path: "people", classification: "direct-identifier", transform: "digest" },
  ...["crm-doc-download", "crm-doc-download-search-records", "crm-doc-download-reference", "crm-doc-download-read-idocs", "crm-doc-download-package-worksheets"].map(id =>
    ({ scope: workflowInput(id), path: "people", classification: "direct-identifier", transform: "digest" })),
  ...["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"].flatMap(id => [
    ...open(gateResult(id, "document-row-choice"), "state", "decision"), ...population(gateResult(id, "document-row-choice"), "people"),
    { scope: gateResult(id, "document-row-choice"), path: "referenceDigest", classification: "sensitive-hr", transform: "drop" },
    { scope: gateResult(id, "document-row-choice"), path: "sourceDigests", classification: "sensitive-hr", transform: "drop" },

  ]),
  ...open(taskOutput("extraction/extract-pdf-pages"), "pageCount"),
  ...ocrPrivateLeaves(taskOutput("extraction/extract-pdf-pages"), "pages"),
  ...ocrManifestHeadLeaves(taskOutput("workflow:ocr/read-source-pages"), "manifest."),
  ...[taskOutput("workflow:ocr-page/read-page-reading"), taskOutput("workflow:ocr-page/read-manual-reading")].flatMap(ocrPageReadingLeaves),
  ...ocrReviewCheckpointLeaves(taskOutput("workflow:ocr/read-review-seed"), ""),
  ...ocrPrivateLeaves(taskOutput("workflow:ocr/read-result"), "review.digest", "identities"),
  ...["ocr", "ocr-source-pages"].flatMap(id => [
    ...ocrArtifactLeaves(workflowInput(id), "document."),
    ...ocrRosterLeaves(workflowInput(id), "roster."),
    ...open(workflowInput(id), "approval", "formType", "reading.kind", "extractWithOcr", "assertedPageCount", "rosterChoice"),
    ...ocrPrivateLeaves(workflowInput(id), "sourceRunId", "fileName", "readingId", "reading.actorId", "reading.assertions"),
  ]),
  ...["ocr-page", "ocr-page-reading"].flatMap(id => [
    ...ocrPageInputLeaves(workflowInput(id), "page."),
    ...open(workflowInput(id), "reading.kind"),
    ...ocrPrivateLeaves(workflowInput(id), "reading.actorId"),
    ...ocrExtractionLeaves(workflowInput(id), "reading.extraction."),
    ...ocrPageReadingLeaves(workflowResult(id)),
  ]),
  ...ocrResultLeaves(workflowResult("ocr")),
  ...ocrPrivateLeaves(workflowResult("ocr"), "approvedSnapshot", "approvedSnapshot.snapshotId", "approvedSnapshot.sourceRunId", "approvedSnapshot.digest"),
  ...open(workflowResult("ocr"), "approvedSnapshot.revision", "review.state", "review.step"),
  ...ocrManifestHeadLeaves(workflowResult("ocr-source-pages"), "manifest."),
  ...ocrPrivateLeaves(gateResult("ocr", "approve-records"), "snapshotId", "sourceRunId", "digest"),
  ...open(gateResult("ocr", "approve-records"), "revision"),
]);
