import { expect, it } from "vitest";
import { createWorkflowRecords, WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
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
  expect(isDailyRecordsBatchMember(member, parent, WORKFLOW_RECORDS.edges)).toBe(included);
});

it("includes only approved OnBase filings in OnBase Import records", () => {
  const root = runRecordOf({ seed: 84, shape: "operation" });
  const parent = RunRecordSchema.parse({ ...root, envelope: { ...root.envelope, workflow: "onbase-import" } });
  const child = runRecordOf({ seed: 85, parentSeed: 84, shape: "operation-member" });
  function includesMember(workflow: string, edgeId: string) {
    const member = RunRecordSchema.parse({ ...child, envelope: { ...child.envelope, workflow, parent: {
      runId: parent.envelope.runId, tracePrefix: parent.envelope.traceId, edgeId,
    } } });
    return isDailyRecordsBatchMember(member, parent, WORKFLOW_RECORDS.edges);
  }

  expect(includesMember("onbase", "approved-records")).toBe(true);
  expect(includesMember("onbase", "onbase-filing")).toBe(false);
  expect(includesMember("ocr", "document-ocr")).toBe(false);
});

it("collects batch edges from workflow declarations and defaults the group to the owner", () => {
  expect(WORKFLOW_RECORDS.edges.toSorted((left, right) => left.owner.localeCompare(right.owner))).toEqual([
    { owner: "emergency-contact", member: "emergency-contact-member", edge: "approved-records", group: "emergency-contact" },
    { owner: "emergency-contact-member", member: "onbase", edge: "onbase-filing", group: "emergency-contact" },
    { owner: "i9-check-start", member: "i9-check", edge: "i9-people", group: "i9-check-start" },
    { owner: "onbase-import", member: "onbase", edge: "approved-records", group: "onbase-import" },
  ]);
  const id = WorkflowIdSchema.parse("made-up-batch");
  expect(createWorkflowRecords([{ definition: { id }, records: { members: [{ workflow: "made-up-member", edge: "made-up-people" }] } }]).edges)
    .toEqual([{ owner: "made-up-batch", member: "made-up-member", edge: "made-up-people", group: "made-up-batch" }]);
});
