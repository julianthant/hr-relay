import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { extractFormPageTask } from "../../../../src/backend/processing/ocr/tasks/extract-form-page.js";
import { OCR_EXTRACTION_RESPONSE_HASH } from "../../../../src/models/processing/ocr/extract-form-page.js";
import { accountOcrPages, bindManualOcrPageReading, bindOcrPageReading, ocrExtractionItemId, OcrPageAccountingSchema, OcrPageOutcomeSchema, OcrPageReadingSchema } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { ocrPageWorkInputs } from "../../../../src/models/workflows/ocr/read-source-pages.js";
import { buildOcrReviewSeed } from "../../../../src/models/workflows/ocr/review-seed.js";
import { ocrExtractionId, type OcrPageInput } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { admittedPage, donePage, READ_AT, READING_ID, SOURCE_RUN_ID, sourceFixture, submittedPage } from "../../../support/fixtures/ocr/source-pages.js";

async function fakeProviderPage(input: OcrPageInput, response: unknown, requests: unknown[] = [], observations: unknown[] = []) {
  return extractFormPageTask.impl.run({ input: { formType: input.formType, sourcePage: input.sourcePage, page: input.image },
    ctx: { providers: { "ocr.extract": { call: (payload: unknown) => { requests.push(payload); return Promise.resolve(response); } } },
      recordData: (points: unknown) => { observations.push(points); },
      fail: (code: string) => { throw Object.assign(new Error(code), { code }); },
    } as never });
}

describe("OCR source-bound page processing", () => {
  it("binds every oath page to manual review without provider work or prefilled assertions", () => {
    const { manifest } = sourceFixture(2, "oath");
    const { document, pageCount, pages } = manifest;
    const request = { document, readingId: READING_ID, formType: "oath", extractWithOcr: false, reading: { kind: "subscription" } } as const;
    const rendered = { pageCount, pages };
    assert.deepEqual(ocrPageWorkInputs(request, rendered), { manifest, pages: [] });
    const accounting = accountOcrPages(manifest, READING_ID, [], request);
    const seed = buildOcrReviewSeed({ accounting, roster: null });
    assert.deepEqual(seed.pages, [{ sourcePage: 1, disposition: "manual-entry" }, { sourcePage: 2, disposition: "manual-entry" }]);
    assert.deepEqual(seed.records, []);
    assert.throws(() => ocrPageWorkInputs({ ...request, formType: "i9" }, rendered));
    assert.throws(() => ocrPageWorkInputs({ ...request, reading: { kind: "manual", actorId: "local-operator", assertions: [] } }, rendered));
    assert.throws(() => ocrPageWorkInputs({ ...request, assertedPageCount: 1 }, rendered));
    assert.throws(() => ocrPageWorkInputs(request, { pageCount, pages: pages.slice(1) }));
    assert.throws(() => accountOcrPages(manifest, READING_ID, [], { formType: "oath" }));
  });

  it("processes a valid multi-page positive control through the real OCR task using a fake provider", async () => {
    const { manifest, inputs } = sourceFixture(3);
    const kinds = ["emergency-contact", "blank", "oath"] as const;
    const requests: unknown[] = [], observations: unknown[] = [];
    const outcomes = [];
    for (const [index, input] of inputs.entries()) {
      const extraction = await fakeProviderPage(input, { state: "produced", value: {
        schemaHash: OCR_EXTRACTION_RESPONSE_HASH, value: submittedPage(input, "Example, Avery", kinds[index]),
      } }, requests, observations);
      outcomes.push(OcrPageOutcomeSchema.parse({ ...donePage(input), output: bindOcrPageReading(input, extraction) }));
    }
    const seed = buildOcrReviewSeed({ sourceRunId: SOURCE_RUN_ID, accounting: accountOcrPages(manifest, READING_ID, outcomes), roster: null });
    assert.equal(requests.length, 3);
    assert.equal(observations.length, 3);
    assert.deepEqual(seed.pages.map(page => page.disposition), ["record", "blank", "wrong-form"]);
    assert.equal(seed.records.length, 1);
    assert.equal(seed.accounting.outcomes[1].state, "done");
    assert.equal(seed.records[0].sourcePage, 1);
    assert.equal(seed.records[0].assertedEid, null);
    assert.deepEqual(seed.records[0].issues, ["identity-unverified"]);
  });

  it("refuses provider errors, incomplete fields and mismatched response metadata without successful observations", async () => {
    const { inputs } = sourceFixture();
    const input = inputs[0];
    const complete = submittedPage(input);
    const variants = [
      { response: { state: "unavailable", reason: { code: "adapter-unavailable", message: "OCR provider not connected" } }, code: "provider-unavailable" },
      { response: { state: "invalid-response", reason: "malformed" }, code: "unreadable-page" },
      ...[
        { value: { ...complete, sourcePage: 9 }, code: "unreadable-page" },
        { value: { ...complete, sourceSha256: inputs[1].image.sha256 }, code: "unreadable-page" },
        { value: { ...complete, record: { answers: {} } }, code: "incomplete-extraction" },
      ].map(variant => ({ response: { state: "produced", value: { schemaHash: OCR_EXTRACTION_RESPONSE_HASH, value: variant.value } }, code: variant.code })),
    ];
    for (const { response, code } of variants) {
      const observations: unknown[] = [];
      await assert.rejects(() => fakeProviderPage(input, response, [], observations), error => error instanceof Error && error.message === code);
      assert.deepEqual(observations, []);
    }
  });

  it("retains failure, cancellation and blocked child provenance for the original pages", () => {
    const { manifest, inputs } = sourceFixture(4);
    const outcomes = [donePage(inputs[0]), ...["failed", "cancelled", "blocked"].map((state, index) => OcrPageOutcomeSchema.parse({
      state, itemId: ocrExtractionItemId(inputs[index + 1]), runId: `00000000-0000-4000-8000-00000000040${index}`,
      ...(state === "cancelled" ? { reason: "operator cancelled", cancelledBy: "operator" }
        : { failureId: "00000000-0000-4000-8000-000000000501", ...(state === "blocked" ? { reason: "awaiting resolution" } : {}) }),
    }))];
    const seed = buildOcrReviewSeed({ sourceRunId: SOURCE_RUN_ID, accounting: accountOcrPages(manifest, READING_ID, outcomes), roster: null });
    assert.deepEqual(seed.pages.map(page => page.disposition), ["record", "failed", "cancelled", "blocked"]);
    assert.deepEqual(seed.accounting.outcomes, outcomes);
    assert.equal(seed.records.length, 1);
  });

  it("refuses missing, repeated, reordered, foreign or rebound child results", () => {
    const { manifest, inputs } = sourceFixture();
    const outcomes = inputs.map(input => donePage(input));
    assert.equal(OcrPageAccountingSchema.safeParse({ formType: "emergency-contact", manifest, readingId: READING_ID, outcomes }).success, true);
    for (const wrong of [[outcomes[0]], [outcomes[0], outcomes[0]], [...outcomes].reverse(),
      [outcomes[0], { ...outcomes[1], runId: outcomes[0].runId }],
      [outcomes[0], { ...outcomes[1], output: outcomes[0].state === "done" ? outcomes[0].output : null }]]) {
      assert.equal(OcrPageAccountingSchema.safeParse({ formType: "emergency-contact", manifest, readingId: READING_ID, outcomes: wrong }).success, false);
    }
    assert.throws(() => bindOcrPageReading(inputs[1], admittedPage(inputs[0])), /exact source request/);
  });

  it("validates canonical admitted fields and fingerprints at the reading boundary", () => {
    const { manifest, inputs } = sourceFixture();
    const reading = bindOcrPageReading(inputs[0], admittedPage(inputs[0]));
    assert.throws(() => bindOcrPageReading(inputs[0], { ...reading.extraction, pageFingerprint: "f".repeat(64) }), /canonical admitted/);
    assert.equal(OcrPageReadingSchema.safeParse({ ...reading, extractionId: "f".repeat(64) }).success, false);
    assert.equal(OcrPageReadingSchema.safeParse({ ...reading, input: { ...reading.input, sourcePage: 0 } }).success, false);
    assert.equal(OcrPageAccountingSchema.safeParse({ formType: "emergency-contact", manifest: { ...manifest, fingerprint: "f".repeat(64) },
      readingId: READING_ID, outcomes: inputs.map(input => donePage(input)) }).success, false);
    assert.equal(OcrPageAccountingSchema.safeParse({ formType: "emergency-contact", manifest, readingId: "invalid", outcomes: inputs.map(input => donePage(input)) }).success, false);
    assert.throws(() => bindOcrPageReading(inputs[0], { ...reading.extraction,
      record: { ...reading.extraction.record, answers: [] } }));
    assert.equal(reading.extraction.readAt, READ_AT);
  });

  it("admits an Emergency Contact reading stored by the Emergency Contact build", () => {
    const { inputs: [input] } = sourceFixture(1);
    const read: Record<string, string> = { "contact.name": "Example, Robin", "contact.relationship": "Spouse", "employee.name": "Example, Avery" };
    const paths = ["contact.address1", "contact.cellPhone", "contact.city", "contact.homePhone", "contact.name", "contact.postalCode",
      "contact.relationship", "contact.state", "contact.workPhone", "employee.address1", "employee.cellPhone", "employee.city",
      "employee.dateCompleted", "employee.employeeId", "employee.homePhone", "employee.name", "employee.postalCode", "employee.state"];
    const stored = { input, extractionId: ocrExtractionId(input), extraction: { formType: "emergency-contact",
      source: { kind: "provider", providerId: "chatgpt-subscription", modelId: "synthetic-test-model" }, readAt: READ_AT,
      sourceSha256: input.image.sha256, sourcePage: 1, pageKind: "emergency-contact",
      record: { answers: paths.map(path => path in read ? { state: "read", path, raw: read[path], value: read[path], confidence: 0.9 }
        : { state: "absent", path, reason: "blank" }), blockingPaths: [],
      answersFingerprint: "e8f0de6ca410751f6cc93d6d41da61e625705a707242570fcf0c8f4fef12e53f" },
      pageFingerprint: "cb76f330876b5d31e2318727d51c5f3cd6fb16cdcaf44114a74375cf82fcf0c5" } };
    assert.deepEqual(OcrPageReadingSchema.safeParse(stored).error?.issues ?? [], []);
  });

  it("admits manual assertions without provider inference and refuses foreign operator or page bindings", () => {
    const { inputs } = sourceFixture();
    const manual = { ...submittedPage(inputs[0]), source: { kind: "operator", actorId: "local-operator" } };
    const reading = bindManualOcrPageReading(inputs[0], "local-operator", manual);
    assert.deepEqual(reading.extraction.source, manual.source);
    assert.equal(reading.extraction.record?.answers.find(answer => answer.path === "contact.address1")?.state, "absent");
    assert.throws(() => bindManualOcrPageReading(inputs[0], "another-operator", manual), /asserting operator/);
    assert.throws(() => bindManualOcrPageReading(inputs[1], "local-operator", manual), /exact source request/);
    assert.throws(() => bindManualOcrPageReading(inputs[0], "local-operator", submittedPage(inputs[0])), /asserting operator/);
    assert.throws(() => bindOcrPageReading(inputs[0], reading.extraction), /subscription provider/);
  });
});
