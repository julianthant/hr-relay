import { expect, it } from "vitest";
import { isDailyRecordsBatchMember } from "../../../../src/backend/runs/queries/daily-records-population.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

it.each([
  ["emergency-contact", "emergency-contact-member", "approved-records", true],
  ["emergency-contact-member", "onbase", "onbase-filing", true],
  ["i9-check-start", "i9-check", "i9-people", true],
  ["emergency-contact", "ocr", "document-ocr", false],
  ["ocr", "person-lookup", "ocr-identities", false],
  ["onboarding", "i9-lookup", "i9-lookup", false],
])("classifies %s -> %s on %s as Records membership %s", (owner, workflow, edgeId, included) => {
  const root = runRecordOf({ seed: 84, shape: "operation" });
  const child = runRecordOf({ seed: 85, parentSeed: 84, shape: "operation-member" });
  const parent = RunRecordSchema.parse({ ...root, envelope: { ...root.envelope, workflow: owner } });
  const member = RunRecordSchema.parse({ ...child, envelope: { ...child.envelope, workflow, parent: {
    runId: parent.envelope.runId, tracePrefix: parent.envelope.traceId, edgeId,
  } } });
  expect(isDailyRecordsBatchMember(member, parent)).toBe(included);
});
