import { defineTask } from "../../../../workflow-kit/task.js";
import { CrmReadIdocs } from "../../../../models/systems/crm/read-idocs.js";
import { CrmDownloadIssue, CrmDownloadedPeopleSchema, CrmIdocsBytesSchema, type CrmIdocsBytes, type CrmDocumentIdentity } from "../../../../models/systems/crm/documents.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { crmDocumentIndices, matchesCrmDocumentSubject } from "../../../../rules/crm-doc-download/documents.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { crmDriver } from "../driver-declaration.js";

function problemOf(read: CrmIdocsBytes, identity: CrmDocumentIdentity, indices?: number[]) {
  if (canonicalJsonStringify(read.identity) !== canonicalJsonStringify(identity)) return "identity";
  if (read.totalDocuments === 0) return indices === undefined ? "empty" : "selection";
  const expected = crmDocumentIndices(read.totalDocuments, indices);
  if (read.documents.length !== expected.length || read.documents.some((document, index) => document.index !== expected[index])) return "selection";
  const names = new Set<string>();
  for (const document of read.documents) {
    const name = document.fileName.normalize("NFC").toLowerCase();
    if (names.has(name) || Buffer.from(document.bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") return "pdf";
    names.add(name);
  }
  return undefined;
}

export const readIdocsTask = defineTask(crmDriver, CrmReadIdocs, {
  sessions: [{ system: "crm", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const people = [];
    let knownIssue = false;
    for (const record of input.records) {
      ctx.signal.throwIfAborted();
      if (!matchesCrmDocumentSubject(record.subject, record.identity)) return ctx.fail("CRM_DOCUMENT_DOWNLOAD_FAILED", ERROR_CATALOG.CRM_DOCUMENT_DOWNLOAD_FAILED.text);
      let read;
      try {
        read = CrmIdocsBytesSchema.parse(await ctx.driver.readIdocs({ recordId: record.identity.recordId, subject: record.subject,
          ...(input.docIndices === undefined ? {} : { docIndices: input.docIndices }) }));
        const problem = problemOf(read, record.identity, input.docIndices);
        if (problem !== undefined) {
          people.push({ ...record, problem, documents: [] });
          continue;
        }
      } catch (cause) {
        ctx.signal.throwIfAborted();
        const problem = cause instanceof CrmDownloadIssue ? cause.problem : "download";
        knownIssue ||= problem !== "download";
        people.push({ ...record, problem, documents: [] });
        continue;
      }
      const documents = [];
      for (const document of read.documents) {
        ctx.signal.throwIfAborted();
        documents.push({ index: document.index, fileName: document.fileName, artifact: await ctx.artifacts.put(document.bytes, { mediaType: "application/pdf" }) });
      }
      people.push({ ...record, totalDocuments: read.totalDocuments, documents });
    }
    ctx.signal.throwIfAborted();
    if (!knownIssue && people.every(person => "problem" in person && person.problem !== "empty")) {
      return ctx.fail("CRM_DOCUMENT_DOWNLOAD_FAILED", ERROR_CATALOG.CRM_DOCUMENT_DOWNLOAD_FAILED.text);
    }
    const output = CrmDownloadedPeopleSchema.parse({ people, ...(people.every(person => "problem" in person) ? { empty: true } : {}) });
    ctx.recordData({ direction: "read", field: "people", value: output.people });
    if (output.empty) ctx.recordData({ direction: "read", field: "empty", value: true });
    return output;
  },
});
