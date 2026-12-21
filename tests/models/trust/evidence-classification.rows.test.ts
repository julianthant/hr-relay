import { redactValue } from "../../../src/rules/redaction/redaction.js";
import { SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct } from "../../../src/models/systems/ucpath/save-sct-phase.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import {
  EVIDENCE_FIELD_CLASSIFICATIONS, classifyEvidenceLeaf, evidenceLeaves, redactEvidenceLeaf,
  evidenceScopeKey,
  type EvidenceFieldClassification,
} from "../../../src/models/trust/evidence-classification.js";

const EXPECTED_DIGEST = "b290a67d7d17466e668ecad12367d932b6eab6b7762b4bec6a0c574a5a9facaf";

function classificationDigest(rows: readonly EvidenceFieldClassification[]): string {
  const triples = rows.map(({ scope, path, classification }) =>
    JSON.stringify([evidenceScopeKey(scope), path, classification]));
  return createHash("sha256").update(triples.sort().join("\n")).digest("hex");
}

it("pins the number of evidence classification rows", () => {
  assert.equal(EVIDENCE_FIELD_CLASSIFICATIONS.length, 4245);
});

it("declares each evidence scope and path only once", () => {
  const keys = EVIDENCE_FIELD_CLASSIFICATIONS.map(({ scope, path }) =>
    JSON.stringify([evidenceScopeKey(scope), path]));
  assert.equal(new Set(keys).size, keys.length);
});

it("pins every evidence classification independent of declaration order", () => {
  assert.equal(classificationDigest(EVIDENCE_FIELD_CLASSIFICATIONS), EXPECTED_DIGEST);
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
