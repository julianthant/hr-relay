import { CrmDiscoveredRecordSchema } from "../../../src/models/systems/crm/search-onboarding-records.js";

export const recoveryRecord = CrmDiscoveredRecordSchema.parse({
  recordId: "ONB-1", recordUrl: "https://example.invalid/record/1", emplId: "10000001",
  name: "Example, Person", department: "", firstDayOfService: "", dateSigned: "",
});
export const anotherRecoveryForm = { ...recoveryRecord, recordId: "ONB-2", recordUrl: "https://example.invalid/record/2" };
