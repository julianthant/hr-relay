import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, population, privateHr, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import { approvedOcrReferenceLeaves } from "./support/approved-ocr-leaves.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

function onbaseTargetLeaves(scope: EvidenceValueScope): unknown[] {
  return [
    ...person(scope, "ucpathId", "fallback.lastName", "fallback.firstName", "fallback.middleName", "fallback.suffix"),
    ...open(scope, "sourcePage", "document.bytes", "document.mediaType", "fallback.departmentName", "fallback.departmentCode",
      "fallback.viceChancellor", "fallback.viceChancellorCode"),
    ...["document.id", "document.sha256", "pageSha256"].map(path => ({ scope, path, classification: "direct-identifier", transform: "drop" })),
  ];
}

function onbaseSavedLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  const at = (path: string): string => prefix.length === 0 ? path : `${prefix}.${path}`;
  return [
    ...person(scope, at("ucpathId")),
    ...open(scope, at("documentType"), at("documentName"), at("source")),
    { scope, path: at("documentId"), classification: "direct-identifier", transform: "digest" },
    { scope, path: at("pageSha256"), classification: "direct-identifier", transform: "drop" },
  ];
}

export const onbaseRows: readonly unknown[] = deepFreeze([
  ...["onbase-lookup", "onbase-lookup-lookup"].flatMap(id => [
    ...person(workflowInput(id), "emplId"),
    { scope: workflowInput(id), path: "pageSha256", classification: "direct-identifier", transform: "drop" },
  ]),
  ...[taskOutput("onbase/read-documents"), workflowResult("onbase-lookup"), workflowResult("onbase-lookup-lookup")].flatMap(scope => open(scope, "state", "matches", "reason", "comparisonMode")),
  ...["onbase", "onbase-source-page", "onbase-import-document"].flatMap(id => onbaseTargetLeaves(workflowInput(id))),
  ...["onbase", "onbase-source-page", "onbase-import-document"].flatMap(id => person(workflowInput(id), "referenceName")),
  ...onbaseTargetLeaves(taskOutput("onbase/read-source-page")),
  ...onbaseTargetLeaves(workflowResult("onbase-source-page")),
  ...[workflowResult("onbase"), workflowResult("onbase-import-document"), taskOutput("onbase/upload-import")].flatMap(scope => [
    ...onbaseSavedLeaves(scope, "savedDocument"),
    ...open(scope, "disposition"),
  ]),
  ...onbaseSavedLeaves(writeProof("onbase/upload-import")),
  ...["onbase-import", "onbase-import-members"].flatMap(id => [
    ...privateHr(workflowInput(id), "document.id", "document.sha256", "fileName", "readingId", "reading.actorId", "reading.assertions"),
    ...open(workflowInput(id), "document.bytes", "document.mediaType", "reading.kind", "extractWithOcr"),
  ]),
  ...[workflowResult("onbase-import"), workflowResult("onbase-import-members"), taskOutput("workflow:onbase-import/read-result")].flatMap(scope => [
    ...approvedOcrReferenceLeaves(scope, "approval."), ...privateHr(scope, "members"),
  ]),
  ...person(taskOutput("onbase/stage-import"), "observedEid", "keywords.ucpathId", "keywords.lastName", "keywords.firstName"),
  ...open(taskOutput("onbase/stage-import"), "stagedPageState", "keywords.documentName", "keywords.departmentName", "keywords.departmentCode",
    "keywords.viceChancellor", "keywords.viceChancellorCode"),
  { scope: taskOutput("onbase/stage-import"), path: "pageSha256", classification: "direct-identifier", transform: "drop" },
  ...[taskOutput("onbase/match-import"), taskOutput("onbase/verify-import")].flatMap(scope => [
    ...onbaseSavedLeaves(scope, "proof"),
    ...open(scope, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
    ...population(scope, "evidence"),
    ...["queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"].map(path => ({
      scope, path, classification: "direct-identifier", transform: "drop",
    })),
  ]),
]);
