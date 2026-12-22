import assert from "node:assert/strict";
import { it } from "vitest";
import type { z } from "zod";
import { VerifyRecovery } from "../../../../src/models/workflows/person-lookup/verify-recovery.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { taskFailer } from "../../../../src/workflow-kit/task.js";
import { verifyRecoveryTask } from "../../../../src/workflows/person-lookup/tasks/verify-recovery.js";
import { anotherRecoveryForm, recoveryRecord } from "../../../support/fixtures/person-lookup-recovery.js";

type Evidence = z.input<typeof VerifyRecovery.input>;

const records = [recoveryRecord, anotherRecoveryForm];
const mixedRecords = [recoveryRecord, anotherRecoveryForm, { ...anotherRecoveryForm, recordId: "ONB-3", emplId: "10000002" }];
const selected = { selectedRecord: recoveryRecord };
const repeated = { discoveredRecords: records, repeatedCrm: { records } };

function runRecovery(evidence: Partial<Evidence>) {
  const input = VerifyRecovery.input.parse({
    eid: recoveryRecord.emplId, selectedRecord: null, discoveredRecords: null, assertedIdentity: false, ...evidence,
  });
  const points: unknown[] = [];
  const result = verifyRecoveryTask.impl.run({ input, ctx: {
    signal: new AbortController().signal,
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    fail: taskFailer(VerifyRecovery),
    recordData: point => { points.push(point); },
  } });
  return { result, points };
}

it.each<{ title: string; evidence: Partial<Evidence>; verified: true | null }>([
  { title: "refuses absent evidence", evidence: {}, verified: null },
  { title: "accepts an explicit assertion", evidence: { assertedIdentity: true }, verified: true },
  { title: "accepts verified identity with refreshed dates", evidence: {
    ...selected, verifiedCrm: { state: "checked", records: [{ ...recoveryRecord, firstDayOfService: "07/01/2026" }] },
  }, verified: true },
  { title: "refuses an empty reopen even with an assertion", evidence: {
    ...selected, assertedIdentity: true, verifiedCrm: { state: "checked", records: [] },
  }, verified: null },
  { title: "refuses a failed reopen even with an assertion", evidence: {
    ...selected, assertedIdentity: true, verifiedCrm: { state: "check-failed", code: "PERSON_LOOKUP_CRM_CHECK_FAILED", reason: "Unavailable" },
  }, verified: null },
  { title: "accepts the exact repeated forms", evidence: repeated, verified: true },
  { title: "refuses an empty repeat even with an assertion", evidence: {
    discoveredRecords: [], repeatedCrm: { records: [] }, assertedIdentity: true,
  }, verified: null },
  { title: "refuses discovery without a repeat even with an assertion", evidence: {
    discoveredRecords: records, assertedIdentity: true,
  }, verified: null },
  { title: "refuses changed forms with the same EID", evidence: {
    ...repeated, repeatedCrm: { records: [recoveryRecord, { ...anotherRecoveryForm, dateSigned: "07/01/2026" }] },
  }, verified: null },
  { title: "refuses an exact repeat with mixed EIDs", evidence: {
    discoveredRecords: mixedRecords, repeatedCrm: { records: mixedRecords },
  }, verified: null },
  { title: "refuses duplicate copies of one form", evidence: {
    discoveredRecords: [recoveryRecord, recoveryRecord], repeatedCrm: { records: [recoveryRecord, recoveryRecord] },
  }, verified: null },
])("$title", async ({ evidence, verified }) => {
  const { result, points } = runRecovery(evidence);
  assert.deepEqual(await result, { verified });
  assert.deepEqual(points, [{ direction: "read", field: "verified", value: verified }]);
});

it.each([
  { field: "record ID", record: { ...recoveryRecord, recordId: anotherRecoveryForm.recordId } },
  { field: "record URL", record: { ...recoveryRecord, recordUrl: anotherRecoveryForm.recordUrl } },
  { field: "name", record: { ...recoveryRecord, name: "Example, Other" } },
  { field: "employee ID", record: { ...recoveryRecord, emplId: "10000002" } },
])("reports structured CRM identity drift when the reopened $field differs", async ({ record }) => {
  const { result, points } = runRecovery({
    ...selected, assertedIdentity: true, verifiedCrm: { state: "checked", records: [record] },
  });
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof TaskError);
    assert.equal(error.taskId, VerifyRecovery.id);
    assert.equal(error.code, "PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT");
    assert.equal(error.transient, false);
    return true;
  });
  assert.deepEqual(points, []);
});
