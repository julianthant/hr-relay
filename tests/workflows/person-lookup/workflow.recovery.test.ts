import assert from "node:assert/strict";
import { it } from "vitest";
import { CrmDiscoveredRecordSchema, type CrmDiscoveredRecord } from "../../../src/models/systems/crm/search-onboarding-records.js";
import { PersonLookupInput } from "../../../src/models/workflows/person-lookup/input.js";
import { resolvePersonLookupIdentity } from "../../../src/rules/matching/person-lookup.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { personLookupDescriptor } from "../../support/helpers/registered-workflows.js";

const record = CrmDiscoveredRecordSchema.parse({
  recordId: "ONB-1", recordUrl: "https://example.invalid/ONB-1", emplId: "10000001", name: "Example, Person",
  department: "Housing", firstDayOfService: "07/01/2026", dateSigned: "06/25/2026",
});
const second = { ...record, recordId: "ONB-2", recordUrl: "https://example.invalid/ONB-2" };
const forms = [record, second];
const input = PersonLookupInput.parse({ name: record.name });
const identity = resolvePersonLookupIdentity({ input, crm: { state: "checked", records: [record] } });
const other = CrmDiscoveredRecordSchema.parse({ ...second, emplId: "10000002" });

function recover({ selected = false, reopened, discovered, repeated, asserted = false, mismatch = false, failed = false }: {
  selected?: boolean; reopened?: CrmDiscoveredRecord[]; discovered?: CrmDiscoveredRecord[]; repeated?: CrmDiscoveredRecord[];
  asserted?: boolean; mismatch?: boolean; failed?: boolean;
}) {
  const node = descriptorRuntimeNodes(personLookupDescriptor).find(entry => entry.id === "crm-only-recovery");
  assert.ok(node?.kind === "task");
  assert.ok(identity.crmIdentity);
  return node.bind({ input, asserted: asserted ? ["crm-identity"] : [], outputs: {
    "crm-identity": { ...identity, crmIdentity: mismatch ? { ...identity.crmIdentity, emplId: other.emplId } : identity.crmIdentity,
      crmRecord: selected ? record : null, unselectedCrmRecords: discovered ?? null },
    ...(failed ? { "crm-selected-record": { state: "check-failed", code: "PERSON_LOOKUP_CRM_CHECK_FAILED", reason: "Unavailable" } }
      : reopened === undefined ? {} : { "crm-selected-record": { state: "checked", records: reopened } }),
    ...(repeated === undefined ? {} : { "crm-results": { records: repeated } }),
  } });
}

it("requires an explicit matching CRM assertion when there are no observed forms", () => {
  assert.deepEqual(recover({ asserted: true }), { kind: "by-eid", emplId: record.emplId });
  assert.throws(() => recover({}), TaskError);
  assert.throws(() => recover({ asserted: true, mismatch: true }), TaskError);
});

it("requires a single verified reopen without competing results and allows refreshed dates", () => {
  const selected = { selected: true, asserted: true };
  const reopened = [{ ...record, firstDayOfService: "07/02/2026", dateSigned: "06/26/2026" }];
  assert.deepEqual(recover({ selected: true, reopened }), { kind: "by-eid", emplId: record.emplId });
  assert.throws(() => recover(selected), TaskError);
  assert.throws(() => recover({ ...selected, failed: true }), TaskError);
  assert.throws(() => recover({ ...selected, reopened: [] }), TaskError);
  assert.throws(() => recover({ ...selected, reopened: forms }), TaskError);
  assert.throws(() => recover({ ...selected, reopened, discovered: forms, repeated: forms }), TaskError);
  assert.throws(() => recover({ ...selected, reopened, repeated: forms }), TaskError);
  assert.throws(() => recover({ asserted: true, reopened }), TaskError);
});

it.each([
  { field: "recordId", change: { recordId: second.recordId } },
  { field: "recordUrl", change: { recordUrl: second.recordUrl } },
  { field: "name", change: { name: "Example, Other" } },
  { field: "emplId", change: { emplId: other.emplId } },
])("reports nontransient identity drift when the selected CRM $field changes", ({ change }) => {
  assert.throws(() => recover({ selected: true, asserted: true, reopened: [{ ...record, ...change }] }), (error: unknown) => {
    assert.ok(error instanceof TaskError);
    assert.equal(error.taskId, "crm/verify-onboarding-record");
    assert.equal(error.code, "PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT");
    assert.equal(error.transient, false);
    return true;
  });
});

it("requires an exact repeat of distinct forms with one employee ID even under assertion", () => {
  assert.deepEqual(recover({ discovered: forms, repeated: forms }), { kind: "by-eid", emplId: record.emplId });
  for (const evidence of [
    { discovered: [], repeated: [] }, { discovered: forms }, { repeated: forms },
    { discovered: forms, repeated: [record, { ...second, dateSigned: "06/26/2026" }] },
    { discovered: forms, repeated: forms, reopened: [record] },
    ...[[record], [record, record], [record, other]].map(records => ({ discovered: records, repeated: records })),
  ]) {
    assert.throws(() => recover({ ...evidence, asserted: true }), { code: "PERSON_LOOKUP_CRM_RESULTS_CHANGED" });
  }
});
