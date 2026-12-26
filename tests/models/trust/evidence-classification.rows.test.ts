import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import {
  EVIDENCE_FIELD_CLASSIFICATIONS, classifyEvidenceLeaf,
  evidenceScopeKey,
  type EvidenceFieldClassification,
} from "../../../src/models/trust/evidence-classification.js";

const EXPECTED_DIGEST = "2eaa13fed625d964be441cc92ea4da07828b72fd71fddd5078b01c63b936d942";
const NON_STANDALONE_OCR_DIGEST = "617f12dbbec80d72036e2d0c14d8f53cc65f1cc927e6fe861d035738c780ac5f";

const standaloneOcrInput = {
  allowed: ["document.bytes", "document.mediaType", "formType", "reading.kind", "rosterChoice", "rosterMode",
    "roster.readAt", "roster.workbookType", "roster.workbookVersion"],
  dropped: ["document.id", "document.sha256", "fileName", "readingId", "roster",
    "roster.referenceDigest", "roster.rows", "roster.workbookId"],
};
const standaloneOcrResult = { allowed: ["state"], dropped: [] };
const standaloneOcrChoice = { allowed: ["decision"], dropped: ["referenceDigest", "rows"] };
const standaloneOcrRows = new Map<string, { allowed: readonly string[]; dropped: readonly string[] }>([
  ...["standalone-ocr", "standalone-ocr-read-document"].flatMap(id => [
    [`workflow-input:${id}`, standaloneOcrInput],
    [`workflow-result:${id}`, standaloneOcrResult],
    [`gate-result:${id}/worksheet-row-choice`, standaloneOcrChoice],
  ] as const),
  ["task-output:workflow:standalone-ocr/read-review", standaloneOcrResult] as const,
]);

function classificationDigest(rows: readonly EvidenceFieldClassification[]): string {
  const triples = rows.map(({ scope, path, classification }) =>
    JSON.stringify([evidenceScopeKey(scope), path, classification]));
  return createHash("sha256").update(triples.sort().join("\n")).digest("hex");
}

it("pins the number of evidence classification rows", () => {
  assert.equal(EVIDENCE_FIELD_CLASSIFICATIONS.length, 4238);
});

it("declares each evidence scope and path only once", () => {
  const keys = EVIDENCE_FIELD_CLASSIFICATIONS.map(({ scope, path }) =>
    JSON.stringify([evidenceScopeKey(scope), path]));
  assert.equal(new Set(keys).size, keys.length);
});

it("pins every evidence classification independent of declaration order", () => {
  assert.equal(classificationDigest(EVIDENCE_FIELD_CLASSIFICATIONS), EXPECTED_DIGEST);
  const otherRows = EVIDENCE_FIELD_CLASSIFICATIONS.filter(row => !standaloneOcrRows.has(evidenceScopeKey(row.scope)));
  assert.equal(classificationDigest(otherRows), NON_STANDALONE_OCR_DIGEST);
  for (const [key, { allowed, dropped }] of standaloneOcrRows) {
    const actual = EVIDENCE_FIELD_CLASSIFICATIONS.filter(row => evidenceScopeKey(row.scope) === key)
      .map(({ path, classification, transform }) => [path, classification, transform]);
    const expected = [
      ...allowed.map(path => [path, "safe-diagnostic", "allow"]),
      ...dropped.map(path => [path, "sensitive-hr", "drop"]),
    ];
    assert.deepEqual(actual.sort(), expected.sort(), key);
  }
});

it("detects a single reclassified evidence row", () => {
  const [first, ...rest] = EVIDENCE_FIELD_CLASSIFICATIONS;
  assert.ok(first);
  const classification = first.classification === "secret" ? "sensitive-hr" : "secret";
  assert.notEqual(classificationDigest([{ ...first, classification, transform: "drop" }, ...rest]), EXPECTED_DIGEST);
});

function classification(key: string, path: string) {
  const row = EVIDENCE_FIELD_CLASSIFICATIONS.find(entry => evidenceScopeKey(entry.scope) === key && entry.path === path);
  assert.ok(row, key + " " + path);
  const leaf = classifyEvidenceLeaf(row.scope, path);
  return [leaf.classification, leaf.transform];
}

const documentScope = "task-output:kuali/read-separation-document";
const diagnostic = ["safe-diagnostic", "allow"];
const identifier = ["direct-identifier", "last4"];

it("allows field states without disclosing identities", () => {
  for (const path of ["employee.name", "employee.eid", "timekeeper.name"]) {
    assert.deepEqual(classification(documentScope, path + ".state"), diagnostic);
    assert.deepEqual(classification(documentScope, path + ".reason"), diagnostic);
  }
});

it("protects each person value leaf", () => {
  for (const path of ["employee.name", "employee.eid", "timekeeper.name"]) {
    assert.deepEqual(classification(documentScope, path + ".value"), identifier);
  }
});

it("keeps document addresses distinct from people", () => {
  for (const path of ["documentNumber", "actionId", "actionHref", "matchedLinkCount"]) {
    assert.deepEqual(classification("task-output:kuali/search-separation-action", path), diagnostic);
  }
});

it("requires each identity gate to declare its own scope", () => {
  const keys = EVIDENCE_FIELD_CLASSIFICATIONS.filter(row => row.scope.kind === "gate-result"
    && row.scope.gateId === "identity-approval" && row.path === "eid").map(row => evidenceScopeKey(row.scope));
  for (const workflow of ["separations-identity-check", "separations-ucpath-termination", "separations-kuali-finalization", "separations"]) {
    assert.ok(keys.includes(`gate-result:${workflow}/identity-approval`));
  }
  assert.equal(keys.includes("gate-result:separations-kuali-read/identity-approval"), false);
});

it("counts selected rows in sweep preparation", () => {
  const scope = "task-output:ucpath/stage-pending-termination-sweep";
  assert.deepEqual(classification(scope, "selected"), ["sensitive-hr", "count"]);
  assert.deepEqual(classification(scope, "observedName"), identifier);
  assert.deepEqual(classification(scope, "stagedPageState"), diagnostic);
});

it("keeps probe diagnostics out of verifier scope", () => {
  const scope = "task-output:ucpath/verify-pending-terminations-cleared";
  assert.deepEqual(classification("task-output:ucpath/match-pending-terminations", "diagnostic.state"), diagnostic);
  const verifier = EVIDENCE_FIELD_CLASSIFICATIONS.find(row => evidenceScopeKey(row.scope) === scope);
  assert.ok(verifier);
  assert.throws(() => classifyEvidenceLeaf(verifier.scope, "diagnostic.state"));
});

it("protects finalization approval identity", () => {
  const scope = "gate-result:separations-kuali-finalization/identity-approval";
  assert.deepEqual(classification(scope, "eid"), identifier);
  assert.deepEqual(classification(scope, "evidenceDigest"), ["direct-identifier", "drop"]);
});

it("distinguishes search bounds from the filing operator", () => {
  const scope = "workflow-input:separations";
  for (const path of ["documentNumber", "searchTimeoutMs", "reRead.reason"]) assert.deepEqual(classification(scope, path), diagnostic);
  assert.deepEqual(classification(scope, "timekeeperName"), identifier);
  assert.deepEqual(classification("workflow-input:separations-kuali-read", "actionId"), diagnostic);
});

it("scopes approval evidence to the composed workflow", () => {
  const scope = "gate-result:separations/identity-approval";
  assert.deepEqual(classification(scope, "decision"), diagnostic);
  assert.deepEqual(classification(scope, "eid"), identifier);
  assert.deepEqual(classification(scope, "evidenceDigest"), ["direct-identifier", "drop"]);
});

it("classifies every OnBase lookup input and result leaf including the step proof", () => {
  for (const id of ["onbase-lookup", "onbase-lookup-lookup"]) {
    assert.deepEqual(classification(`workflow-input:${id}`, "emplId"), identifier);
    assert.deepEqual(classification(`workflow-input:${id}`, "pageSha256"), ["direct-identifier", "drop"]);
    for (const field of ["state", "matches", "reason", "comparisonMode"]) assert.deepEqual(classification(`workflow-result:${id}`, field), diagnostic);
  }
  for (const field of ["state", "matches", "reason", "comparisonMode"]) assert.deepEqual(classification("task-output:onbase/read-documents", field), diagnostic);
});

it("protects Smart HR search identifiers and free-form action text at every evidence boundary", () => {
  for (const scope of ["workflow-input:ucpath-transaction-lookup", "workflow-input:ucpath-transaction-lookup-search"]) {
    assert.deepEqual(classification(scope, "emplId"), identifier);
    assert.deepEqual(classification(scope, "transactionNumber"), identifier);
    assert.deepEqual(classification(scope, "action"), ["sensitive-hr", "drop"]);
  }
  for (const scope of ["task-output:ucpath/search-transactions", "workflow-result:ucpath-transaction-lookup",
    "workflow-result:ucpath-transaction-lookup-search"]) {
    assert.deepEqual(classification(scope, "emplId"), identifier);
    assert.deepEqual(classification(scope, "rows.transactionId"), identifier);
    assert.deepEqual(classification(scope, "rows.action"), ["sensitive-hr", "drop"]);
    assert.deepEqual(classification(scope, "rows"), ["sensitive-hr", "count"]);
    assert.deepEqual(classification(scope, "scannedRowCount"), ["safe-diagnostic", "allow"]);
    assert.deepEqual(classification(scope, "appliedFilters"), ["safe-diagnostic", "allow"]);
    assert.deepEqual(classification(scope, "excludedByFilter"), ["safe-diagnostic", "allow"]);
  }
});

it("protects signer identities, dates and captured OCR fields", () => {
  const scope = "workflow-input:oath-signature";
  assert.deepEqual(classification(scope, "emplId"), ["direct-identifier", "digest"]);
  assert.deepEqual(classification(scope, "expectedName"), ["direct-identifier", "digest"]);
  for (const path of ["signatureDate", "record.fields.answers", "record.recordId", "approval.digest"]) {
    assert.deepEqual(classification(scope, path), ["sensitive-hr", "drop"]);
  }
  for (const path of ["signatureDate", "profile.date"]) {
    assert.deepEqual(classification("write-proof:ucpath/save-oath-signature", path), ["sensitive-hr", "drop"]);
  }
  for (const path of ["emplId", "profile.emplId", "profile.displayedName"]) {
    assert.deepEqual(classification("write-proof:ucpath/save-oath-signature", path), ["direct-identifier", "digest"]);
  }
  assert.deepEqual(classification("task-output:ucpath/read-oath-profile", "profile.dates"), ["sensitive-hr", "drop"]);
  assert.deepEqual(classification("write-proof:ucpath/save-oath-signature", "profile.dateCount"), diagnostic);
});
it("drops PeopleSoft alert text for work-study read, stage and commit", () => {
  for (const id of ["read-paypath-position", "stage-paypath-work-study", "submit-paypath-work-study"]) {
    assert.deepEqual(classification("task-output:ucpath/" + id, "alertText"), ["direct-identifier", "drop"]);
  }
});

it.each([
  ["task-output:servicenow/submit-inquiry", ""],
  ["write-proof:servicenow/submit-inquiry", ""],
  ["task-output:servicenow/match-inquiry", "proof."],
  ["workflow-result:oath-upload", "proof."],
  ["workflow-result:oath-upload-inquiry", "proof."],
])("protects the complete inquiry identity in %s", (scope, prefix) => {
  for (const path of ["ticketNumber", "attachment.ticketNumber", "attachment.sha256", "attachment.fileName"]) {
    assert.deepEqual(classification(scope, prefix + path), ["sensitive-hr", "drop"]);
  }
  for (const path of ["attachment.bytes", "attachment.mediaType"]) {
    assert.deepEqual(classification(scope, prefix + path), diagnostic);
  }
});
