import assert from "node:assert/strict";
import { operatorOcrFields } from "../../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../../src/models/ocr/review-record.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { sourceFixture, submittedPage } from "../../fixtures/ocr/source-pages.js";
import type { createRunJourneyWorld } from "./run-journey-world.js";

type JourneyRelay = Awaited<ReturnType<ReturnType<typeof createRunJourneyWorld>["open"]>>;

export async function contactReview(relay: Pick<JourneyRelay, "client">, runId: string, sourcePage: number, { name, phone }: { name: string; phone: string }) {
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "emergency-contact", sourcePage }]);
  const command = async (type: string, expectedRevision: number, payload: unknown) => {
    const result = await relay.client.executeCommand({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type, target: { runId, expectedRevision }, payload });
    assert.equal(result.state, "applied", JSON.stringify(result));
  };
  await command("add-ocr-record", 1 + (sourcePage - 1) * 3, { pages });
  const section = await relay.client.runSection(runId, "review");
  assert.ok(section.section === "review" && section.payload.ocr);
  const { revision } = section.payload.ocr;
  const record = revision.records.at(-1);
  assert.ok(record);
  const [input] = sourceFixture().inputs;
  assert.ok(input);
  const sample = submittedPage(input, "Example, Manual");
  assert.ok(sample.record);
  const fields = operatorOcrFields(revision.seed, pages, { ...sample.record.answers,
    "employee.employeeId": { state: "read", raw: "10800001", confidence: 1 },
    "contact.name": { state: "read", raw: name, confidence: 1 },
    "contact.cellPhone": { state: "read", raw: phone, confidence: 1 },
  }, systemClock.now().toISOString());
  await command("correct-ocr-record", revision.revision, { recordId: record.recordId, fields, assertedEid: "10800001",
    contactAddress: { kind: "explicit", fields: { address1: "1 Example Street", address2: "Unit 2", city: "Example", state: "CA", postalCode: "90000", country: "United States" } } });
  await command("restore-ocr-record", revision.revision + 1, { recordId: record.recordId });
  return record.recordId;
}
