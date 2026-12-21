import type { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { VerifyRecovery } from "../../../models/workflows/person-lookup/verify-recovery.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { defineTask } from "../../../workflow-kit/task.js";

type RecoveryEvidence = z.output<typeof VerifyRecovery.input>;
type RecoveryVerification = true | null | typeof VerifyRecovery.errorCodes[number];

function verifySelectedRecord({ eid, selectedRecord, verifiedCrm }: RecoveryEvidence): RecoveryVerification {
  if (verifiedCrm?.state !== "checked" || verifiedCrm.records.length !== 1 || selectedRecord === null) return null;
  const [record] = verifiedCrm.records;
  if (selectedRecord.emplId === eid && record?.emplId === eid
    && record.recordId === selectedRecord.recordId && record.recordUrl === selectedRecord.recordUrl
    && record.name === selectedRecord.name) return true;
  return "PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT";
}

function repeatedRecordsVerified({ eid, discoveredRecords, repeatedCrm }: RecoveryEvidence): boolean {
  if (repeatedCrm === undefined || discoveredRecords === null) return false;
  const { records } = repeatedCrm;
  return records.length > 1
    && new Set(records.map(record => record.recordId)).size === records.length
    && records.every(record => record.emplId === eid)
    && canonicalJsonStringify(records) === canonicalJsonStringify(discoveredRecords);
}

function verifyRecovery(evidence: RecoveryEvidence): RecoveryVerification {
  const { selectedRecord, discoveredRecords, verifiedCrm, repeatedCrm, assertedIdentity } = evidence;
  if (verifiedCrm !== undefined || selectedRecord !== null) {
    return discoveredRecords === null && repeatedCrm === undefined ? verifySelectedRecord(evidence) : null;
  }
  if (repeatedCrm !== undefined || discoveredRecords !== null) {
    return repeatedRecordsVerified(evidence) ? true : null;
  }
  return assertedIdentity ? true : null;
}

export const verifyRecoveryTask = defineTask(VerifyRecovery, {
  sessions: [],
  async run({ input, ctx }) {
    const verified = verifyRecovery(input);
    if (typeof verified === "string") return ctx.fail(verified, ERROR_CATALOG[verified].text);
    ctx.recordData({ direction: "read", field: "verified", value: verified });
    return { verified };
  },
});
