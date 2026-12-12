import assert from "node:assert/strict";
import { it } from "vitest";
import { admitManualOcrPageValues, OCR_MANUAL_PAGE_EXAMPLE, parseManualOcrPageValues } from "../../../../src/models/workflows/ocr-page/input.js";

it("binds a manual reading to its operator and original page and refuses a missing oath record", () => {
  const values = parseManualOcrPageValues(OCR_MANUAL_PAGE_EXAMPLE);
  const digest = "a".repeat(64);
  const reading = admitManualOcrPageValues("oath", 2, digest, "local-operator", values);
  assert.deepEqual(reading.source, { kind: "operator", actorId: "local-operator" });
  assert.equal(reading.sourcePage, 2);
  assert.equal(reading.sourceSha256, digest);
  assert.equal(reading.record, null);
  assert.throws(() => admitManualOcrPageValues("oath", 2, digest, "local-operator", { ...values, pageKind: "oath" }),
    /The manual reading does not match the declared form and page kind/);
});
