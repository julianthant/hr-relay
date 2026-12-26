import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { gateResult, open, population, privateHr, taskOutput, workflowInput, workflowResult } from "./row-builders.js";

export const crmDocumentLeaves: readonly unknown[] = deepFreeze([
  ...[taskOutput("crm/search-document-records"), workflowResult("crm-doc-download-search-records")].flatMap(scope =>
    ["records", "problems"].map(path => ({ scope, path, classification: "direct-identifier", transform: "digest" }))),
  ...[taskOutput("crm/read-idocs"), workflowResult("crm-doc-download-read-idocs")].flatMap(scope => open(scope, "empty")),
  ...["crm-doc-download", "crm-doc-download-package-worksheets"].flatMap(id => population(workflowResult(id), "outcomes")),
  { scope: taskOutput("crm/read-idocs"), path: "people", classification: "direct-identifier", transform: "digest" },
  ...[taskOutput("workflow:crm-doc-download/read-document-rows"), workflowResult("crm-doc-download-reference")].flatMap(scope => [
    ...population(scope, "people"), ...open(scope, "state"),
    ...privateHr(scope, "referenceDigest", "sourceDigests"),
  ]),
  ...[taskOutput("workflow:crm-doc-download/read-worksheet-archives"), workflowResult("crm-doc-download"), workflowResult("crm-doc-download-package-worksheets")].flatMap(scope => [
    ...population(scope, "worksheets", "collection.files"),
    ...open(scope, "worksheetCount", "personCount", "documentCount", "collection.artifact.bytes", "collection.artifact.mediaType"),
    ...["collection.artifact.id", "collection.artifact.sha256"].map(path => ({ scope, path, classification: "sensitive-hr", transform: "drop" })),
  ]),
  ...open(workflowResult("crm-doc-download"), "state", "step"),
  ...open(workflowResult("crm-doc-download-package-worksheets"), "state", "step"),
  { scope: workflowResult("crm-doc-download-read-idocs"), path: "people", classification: "direct-identifier", transform: "digest" },
  ...["crm-doc-download", "crm-doc-download-search-records", "crm-doc-download-reference", "crm-doc-download-read-idocs", "crm-doc-download-package-worksheets"].flatMap(id => [
    { scope: workflowInput(id), path: "people", classification: "direct-identifier", transform: "digest" },
    { scope: workflowInput(id), path: "sourceRows", classification: "sensitive-hr", transform: "drop" },
  ]),
  ...["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"].flatMap(id => [
    ...open(gateResult(id, "document-row-choice"), "state", "decision"), ...population(gateResult(id, "document-row-choice"), "people"),
    { scope: gateResult(id, "document-row-choice"), path: "referenceDigest", classification: "sensitive-hr", transform: "drop" },
    { scope: gateResult(id, "document-row-choice"), path: "sourceDigests", classification: "sensitive-hr", transform: "drop" },
  ]),
]);
