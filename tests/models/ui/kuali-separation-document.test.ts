import assert from "node:assert/strict";
import { it } from "vitest";
import {
  KUALI_SEPARATION_FORM_TYPE, KualiSeparationDocumentSchema, KualiSeparationDocumentReadSchema,
  KualiFinalPaySelectionSchema, KualiTextFieldSchema,
} from "../../../src/models/ui/kuali-separation-document.js";

const route = { actionId: "a".repeat(24), observedAt: "2026-08-01T18:00:00.000Z" };

it("compares the observed form name exactly", () => {
  const form = KualiSeparationDocumentSchema.shape.formType;
  const match = { observed: KUALI_SEPARATION_FORM_TYPE, matches: true };
  assert.deepEqual(form.parse(match), match);
  assert.throws(() => form.parse({ ...match, observed: KUALI_SEPARATION_FORM_TYPE.toLowerCase() }));
});

it("requires evidence for an empty control", () => {
  const empty = { state: "absent", reason: "empty control" };
  assert.deepEqual(KualiTextFieldSchema.parse(empty), empty);
  for (const value of [{ state: "absent" }, { state: "present", value: "" }, { state: "failed" }]) {
    assert.throws(() => KualiTextFieldSchema.parse(value));
  }
});

it("keeps all four pay choices distinct from absence", () => {
  for (const value of ["submitted-final-pay-request", "does-not-need-final-pay-student", "does-not-need-final-pay-transfer", "other"]) {
    assert.deepEqual(KualiFinalPaySelectionSchema.parse({ state: "present", value }), { state: "present", value });
  }
  const blank = { state: "absent", reason: "unchecked" };
  assert.deepEqual(KualiFinalPaySelectionSchema.parse(blank), blank);
  assert.throws(() => KualiFinalPaySelectionSchema.parse(undefined));
});

it("rejects timeout as evidence of a matching form", () => {
  const form = KualiSeparationDocumentSchema.shape.formType;
  assert.throws(() => form.parse({ matches: true, timeout: true }));
  assert.throws(() => form.parse({ observed: KUALI_SEPARATION_FORM_TYPE, matches: false }));
});

it("requires the unavailable route and reason", () => {
  const missing = { ...route, state: "document-unavailable", observedUrl: "/actions/missing", reason: "stale action" };
  assert.deepEqual(KualiSeparationDocumentReadSchema.parse(missing), missing);
  assert.throws(() => KualiSeparationDocumentReadSchema.parse({ ...missing, observedUrl: undefined }));
});

it("requires an observed name for a wrong form", () => {
  const wrong = { ...route, state: "not-a-separation-document", documentNumber: "1234", observedFormType: "Other" };
  assert.deepEqual(KualiSeparationDocumentReadSchema.parse(wrong), wrong);
  assert.throws(() => KualiSeparationDocumentReadSchema.parse({ ...wrong, observedFormType: undefined, reason: "timeout" }));
});
