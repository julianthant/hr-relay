import { defineTask } from "../../../../workflow-kit/task.js";
import { CrmSearchDocumentRecords } from "../../../../models/systems/crm/search-document-records.js";
import { CrmSearchMiss, CrmDocumentSearchSchema, CrmDocumentIdentitySchema } from "../../../../models/systems/crm/documents.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { matchesCrmDocumentSubject } from "../../../../rules/crm-doc-download/documents.js";
import { crmDriver } from "../driver-declaration.js";

export const searchDocumentRecordsTask = defineTask(crmDriver, CrmSearchDocumentRecords, {
  sessions: [{ system: "crm", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const records = [], problems = [], seen = new Set<string>();
    for (const subject of input.subjects) {
      ctx.signal.throwIfAborted();
      try {
        const identity = CrmDocumentIdentitySchema.parse(await ctx.driver.findDocumentRecord(subject));
        if (!matchesCrmDocumentSubject(subject, identity) || identity.workEmail === null && identity.personalEmail === null) {
          problems.push({ subject, problem: "identity" });
        } else if (seen.has(identity.recordId)) {
          problems.push({ subject, problem: "duplicate" });
        } else {
          seen.add(identity.recordId);
          records.push({ subject, identity });
        }
      } catch (cause) {
        ctx.signal.throwIfAborted();
        problems.push({ subject, problem: cause instanceof CrmSearchMiss ? cause.problem : "search" });
      }
    }
    ctx.signal.throwIfAborted();
    if (records.length === 0 && problems.every(row => row.problem === "search" || row.problem === "identity")) {
      return ctx.fail("CRM_DOCUMENT_SOURCE_UNAVAILABLE", ERROR_CATALOG.CRM_DOCUMENT_SOURCE_UNAVAILABLE.text);
    }
    const output = CrmDocumentSearchSchema.parse({ records, ...(problems.length === 0 ? {} : { problems }) });
    ctx.recordData({ direction: "read", field: "records", value: output.records });
    if (output.problems !== undefined) ctx.recordData({ direction: "read", field: "problems", value: output.problems });
    return output;
  },
});
