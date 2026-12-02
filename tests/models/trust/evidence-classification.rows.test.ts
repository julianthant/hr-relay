import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import {
  EVIDENCE_FIELD_CLASSIFICATIONS,
  evidenceScopeKey,
  type EvidenceFieldClassification,
} from "../../../src/models/trust/evidence-classification.js";

const EXPECTED_DIGEST = "5f87e7325e61936a9867de7f7292a1864e1882ac59e6c182bbba5efc86985beb";

function classificationDigest(rows: readonly EvidenceFieldClassification[]): string {
  const triples = rows.map(({ scope, path, classification }) =>
    JSON.stringify([evidenceScopeKey(scope), path, classification]));
  return createHash("sha256").update(triples.sort().join("\n")).digest("hex");
}

it("pins the number of evidence classification rows", () => {
  assert.equal(EVIDENCE_FIELD_CLASSIFICATIONS.length, 3604);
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
