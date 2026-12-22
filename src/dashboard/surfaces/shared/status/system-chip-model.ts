import type { z } from "zod";
import type { BrowserSystemIdSchema } from "../../../../rules/identity/ids.js";

export { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";

export type BrowserSystemId = z.infer<typeof BrowserSystemIdSchema>;

export const SYSTEM_LABEL: Record<BrowserSystemId, string> = {
  ucpath: "UCPATH",
  crm: "CRM",
  onbase: "ONBASE",
  kuali: "KUALI",
  servicenow: "SERVICENOW",
  i9: "I9",
  "new-kronos": "NEW KRONOS",
  "old-kronos": "OLD KRONOS",
  sharepoint: "SHAREPOINT",
};
