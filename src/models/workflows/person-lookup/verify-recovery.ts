import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { CrmReadOnboardingResults } from "../../systems/crm/read-onboarding-results.js";
import { CrmDiscoveryOutputSchema } from "../../systems/crm/search-onboarding-records.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { ResolvedIdentitySchema } from "./read-resolved-identity.js";

export const VerifyRecovery = defineTaskContract({
  id: taskId("workflow:person-lookup/verify-recovery"), title: "Verify CRM recovery eligibility", effect: "read",
  input: z.strictObject({
    eid: ResolvedIdentitySchema.shape.recoveryEid.unwrap(),
    selectedRecord: ResolvedIdentitySchema.shape.crmRecord,
    discoveredRecords: ResolvedIdentitySchema.shape.unselectedCrmRecords,
    verifiedCrm: CrmDiscoveryOutputSchema.optional(),
    repeatedCrm: CrmReadOnboardingResults.output.optional(),
    assertedIdentity: z.boolean(),
  }),
  output: z.strictObject({ verified: z.literal(true).nullable() }), errorCodes: ["PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT"],
  subject: { kind: "none", reason: "checks the provenance of the recovery identity already held by the run" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: [],
  example: { verified: null },
});
