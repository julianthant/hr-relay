import { NewKronosReadPayRuleHistory } from "../../../src/models/systems/new-kronos/read-pay-rule-history.js";
import { payRuleProofExample } from "../../../src/models/systems/new-kronos/match-pay-rule.js";
import { redactValue } from "../../../src/rules/redaction/redaction.js";
import { SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct } from "../../../src/models/systems/ucpath/save-sct-phase.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import {
  EVIDENCE_FIELD_CLASSIFICATIONS, classifyEvidenceLeaf, evidenceLeaves, redactEvidenceLeaf,
  evidenceScopeKey, protectWorkflowObservation, redactObservedEvidenceLeaf,
  type EvidenceFieldClassification,
} from "../../../src/models/trust/evidence-classification.js";

const EXPECTED_DIGEST = "8b34c2027a7a78ddbee4aee3e286de62baadbfa42f44d1d3844c8f423aa911ab";
const NON_STANDALONE_OCR_DIGEST = "4751631dbc9d20379f17e29c2316c3f461d794a86acb9183a6b81beba4c1dc52";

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
  assert.equal(EVIDENCE_FIELD_CLASSIFICATIONS.length, 5397);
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
it("drops the Work-Study hire date and its copies in plans, staged comments and transaction evidence", () => {
  const dropped = ["sensitive-hr", "drop"];
  for (const field of ["effectiveDate", "comments"]) {
    assert.deepEqual(classification("task-output:workflow:work-study/read-transaction-plan", field), dropped);
  }
  assert.deepEqual(classification("task-output:ucpath/submit-paypath-work-study", "receipt.effectiveDate"), dropped);
  for (const field of ["effectiveDate", "jobDataComments", "initiatorComments"]) {
    assert.deepEqual(classification("task-output:ucpath/stage-paypath-work-study", "staged.values." + field), dropped);
  }
  for (const id of ["work-study", "work-study-transaction"]) {
    for (const path of ["plan.effectiveDate", "plan.comments", "receipt.effectiveDate"]) {
      assert.deepEqual(classification("workflow-result:" + id, path), dropped);
    }
  }
  for (const verb of ["match", "verify"]) {
    assert.deepEqual(classification("task-output:ucpath/" + verb + "-paypath-work-study", "proof.effectiveDate"), dropped);
  }
  assert.deepEqual(classification("write-proof:ucpath/submit-paypath-work-study", "effectiveDate"), dropped);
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

it("keeps compensation rates and exact employee-record receipts private", () => {
  for (const scope of ["workflow-result:comp-update", "task-output:workflow:comp-update/read-outcome"]) {
    for (const path of ["target.oldRate", "target.newRate", "target.emplRecord", "target.positionNumber", "receipt.transactionId"]) {
      assert.deepEqual(classification(scope, path), ["sensitive-hr", "drop"]);
    }
    assert.deepEqual(classification(scope, "receipt.expectedName"), identifier);
  }
});

it.each([
  ["task-output:new-kronos/read-pay-rule-history", "existing"],
  ["task-output:new-kronos/save-pay-rule", "receipt"],
  ["write-proof:new-kronos/save-pay-rule", ""],
  ["task-output:new-kronos/match-pay-rule", "proof"],
  ["task-output:new-kronos/verify-pay-rule", "proof"],
  ["workflow-result:kronos-pay-rule", "receipt"],
  ["workflow-result:kronos-pay-rule-update", "receipt"],
])("drops pay and review status from the diagnostic projection of %s", (key, prefix) => {
  const row = EVIDENCE_FIELD_CLASSIFICATIONS.find(entry => evidenceScopeKey(entry.scope) === key);
  assert.ok(row);
  for (const presentAtReview of [true, false]) {
    const leaves = evidenceLeaves({ ...payRuleProofExample, presentAtReview }, prefix);
    assert.deepEqual(leaves.map(leaf => leaf.field), ["effectiveDate", "emplId", "kind", "payRule", "presentAtReview", "source"]);
    const projected = leaves.map(leaf => {
      const { classification, transform } = classifyEvidenceLeaf(row.scope, leaf.path);
      const retained = redactEvidenceLeaf(row.scope, leaf);
      assert.deepEqual(retained, { key: leaf.path, state: "allowed", classification, transform: "allow", value: leaf.value });
      const field = redactValue(classification, transform, leaf.value);
      if (leaf.field === "payRule" || leaf.field === "presentAtReview") {
        assert.deepEqual(field, { state: "redacted", classification: "sensitive-hr", transform: "drop" });
      }
      if (leaf.field === "emplId") {
        assert.deepEqual(field, { state: "transformed", classification: "direct-identifier", transform: "last4", value: "0001" });
      }
      return field;
    });
    assert.doesNotMatch(JSON.stringify(projected), /10000001|SX-8-OT-30/u);
  }
});

it("rederives retained Kronos history evidence from the recorded existing field without exposing observations", () => {
  const history = NewKronosReadPayRuleHistory;
  const scope = { kind: "task-output", taskId: history.id } as const;
  const absent = history.output.parse(history.example);
  assert.deepEqual(evidenceLeaves(absent.existing, "existing"), [{ path: "existing", field: "existing", value: null }]);
  assert.deepEqual(evidenceLeaves(absent.existing, "existing").map(leaf => redactEvidenceLeaf(scope, leaf)), [
    { key: "existing", state: "allowed", classification: "sensitive-hr", transform: "allow", value: null },
  ]);
  const { classification, transform } = classifyEvidenceLeaf(scope, "existing");
  assert.deepEqual(redactValue(classification, transform, absent.existing), { state: "redacted", classification: "sensitive-hr", transform: "drop" });
  for (const existing of [null, payRuleProofExample]) {
    const output = history.output.parse({ ...history.example, existing });
    const recorded = evidenceLeaves(existing, "existing");
    const rederived = evidenceLeaves(output).filter(leaf => leaf.field !== "historyDigest");
    assert.deepEqual(recorded.map(leaf => redactEvidenceLeaf(scope, leaf)), rederived.map(leaf => redactEvidenceLeaf(scope, leaf)));
    for (const workflow of ["kronos-pay-rule", "kronos-pay-rule-update"]) {
      for (const leaf of recorded) {
        const observed = redactObservedEvidenceLeaf(scope, leaf);
        assert.deepEqual(protectWorkflowObservation(workflow, history.id, observed),
          { key: leaf.path, state: "redacted", classification: "direct-identifier", transform: "drop" });
      }
    }
  }
});

it("protects the original New Kronos pay rule history fingerprints", () => {
  const history = NewKronosReadPayRuleHistory;
  const scope = `task-output:${history.id}`;
  const present = history.output.parse({ ...history.example, existing: payRuleProofExample });
  const paths = [history.example, present].flatMap(value => evidenceLeaves(value).map(leaf => leaf.path));
  assert.deepEqual([...new Set(paths)].sort(), [
    "existing", "existing.effectiveDate", "existing.emplId", "existing.kind", "existing.payRule",
    "existing.presentAtReview", "existing.source", "historyDigest",
  ]);
  for (const path of ["existing", "existing.payRule", "existing.presentAtReview"]) {
    assert.deepEqual(classification(scope, path), ["sensitive-hr", "drop"]);
  }
  assert.deepEqual(classification(scope, "existing.emplId"), identifier);
  for (const path of ["existing.effectiveDate", "existing.kind", "existing.source"]) {
    assert.deepEqual(classification(scope, path), diagnostic);
  }
  const digest = ["direct-identifier", "digest"];
  assert.deepEqual(classification("task-output:new-kronos/read-pay-rule-history", "historyDigest"), digest);
  assert.deepEqual(classification("task-output:new-kronos/stage-pay-rule", "staged.historyDigest"), digest);
});
it.each([SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct])("classifies precisely the retained output and proof of $id", task => {
  for (const kind of ["task-output", "write-proof"] as const) {
    const scope = { kind, taskId: task.id };
    const leaves = evidenceLeaves(kind === "task-output" ? task.example : task.example.receipt);
    const declared = EVIDENCE_FIELD_CLASSIFICATIONS.filter(row => evidenceScopeKey(row.scope) === evidenceScopeKey(scope));
    assert.deepEqual(declared.map(row => row.path).sort(), leaves.map(leaf => leaf.path).sort());
    const fields = leaves.map(leaf => {
      const { classification, transform } = classifyEvidenceLeaf(scope, leaf.path);
      assert.deepEqual(redactEvidenceLeaf(scope, leaf), { key: leaf.path, state: "allowed", classification, transform: "allow", value: leaf.value });
      const field = redactValue(classification, transform, leaf.value);
      if (Array.isArray(leaf.value)) assert.partialDeepStrictEqual(field, { classification: "sensitive-hr", transform: "count", value: leaf.value.length });
      return field;
    });
    assert.doesNotMatch(JSON.stringify(fields), /Lee, Jordan|SCT900001|10000001|00012345|09\/26\/2026|Apply Work-study/u);
  }
});
