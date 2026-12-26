import { z } from "zod";
import type { StartPlanIngress } from "../../../models/dashboard/start-plan.js";
import type { RunRecord } from "../../../models/run/record.js";
import { CrmReadIdocs } from "../../../models/systems/crm/read-idocs.js";
import { CrmDocDownloadCanonicalInput, CrmSourceRowsSchema } from "../../../models/workflows/crm-doc-download/input.js";
import { CrmDocumentRowChoiceSchema, ReadCrmDocumentRows } from "../../../models/workflows/crm-doc-download/read-document-rows.js";
import { bindCrmWorksheetPeople, crmRowBindings } from "../../../rules/crm-doc-download/reference.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateBatchReferenceExecution } from "../workbook-audit.js";
import { crmReferenceRows } from "../workbook-crm-rows.js";
import { referenceCheckpoint } from "../workbook-reference-checkpoint.js";
import { references } from "../workbook-sources.js";
import { RerunRefusedError } from "./rerun-source.js";

export function crmRerunSubmissions(repositories: AuthorityRepositories, run: RunRecord, submissions: StartPlanIngress["submissions"]) {
  let prior = CrmDocDownloadCanonicalInput.parse(run.input.parsed.value).sourceRows ?? [];
  const downloads = referenceCheckpoint(repositories, run, true, { nodeId: "document-pdfs", contract: CrmReadIdocs });
  if (downloads !== undefined) {
    const rows = referenceCheckpoint(repositories, run, true, { nodeId: "document-rows", contract: ReadCrmDocumentRows });
    if (!rows) throw new RerunRefusedError("source-stale", "CRM source rows are missing.");
    const captured = ReadCrmDocumentRows.output.parse(rows.output.value);
    const execution = authenticateBatchReferenceExecution(repositories, run, crmReferenceRows(repositories, run, true), { retained: true });
    const choice = captured.state === "resolved" ? undefined
      : CrmDocumentRowChoiceSchema.parse(execution?.gate.result.value);
    bindCrmWorksheetPeople(CrmReadIdocs.output.parse(downloads.output.value), captured, choice);
    const libraries = new Map(references(run).map(source => [source.digest, source.value.snapshot.libraryId]));
    const selected = crmRowBindings(choice ?? captured, libraries);
    const owners = new Set(selected.map(row => row.subject));
    prior = CrmSourceRowsSchema.parse([...prior.filter(row => !owners.has(row.subject)), ...selected]);
  }
  return submissions.map((value): StartPlanIngress["submissions"][number] => {
    const { people } = z.strictObject({ people: z.string() }).parse(value);
    return prior.length === 0 ? { people } : { people, sourceRows: prior };
  });
}
