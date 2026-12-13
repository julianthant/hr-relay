import type { z } from "zod";
import type { WorkbookReferenceRowCandidateWireSchema } from "../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { parseCanonicalInputSnapshot } from "../../models/workflow/canonical-input.js";
import { CrmDocDownloadCanonicalInput } from "../../models/workflows/crm-doc-download/input.js";
import { ReadCrmDocumentRows, CrmDocumentRowCandidateSchema, type CrmDocumentRowCapturedCandidateSchema, CrmDocumentRowChoiceSchema, CRM_DOCUMENT_ROW_CHOICE_GATE_ID } from "../../models/workflows/crm-doc-download/read-document-rows.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../models/workflows/onboarding/roster.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { referenceCheckpoint } from "./workbook-reference-checkpoint.js";
import { referencesFor } from "./workbook-sources.js";
import type { BatchRows, BatchCandidate } from "./workbook-references.js";

const invalidNameChoice = "This row's name cells are invalid. Correct the worksheet or choose another row.";

const cellLabel = (value: z.infer<typeof WorkbookReferenceRowCandidateWireSchema>["values"][number]["value"]) =>
  value === null ? "" : typeof value === "object" ? value.value : String(value);

function crmCandidateWire(candidate: z.infer<typeof CrmDocumentRowCapturedCandidateSchema>): BatchCandidate {
  const { row, key } = candidate, { legalName, livedName } = row.names;
  return { sheetId: row.worksheetId, rowId: row.rowId,
    label: `${row.worksheetName} · ${cellLabel(legalName.lastName)}, ${cellLabel(legalName.firstName)} · ${row.rowId}`,
    referenceDigest: candidate.referenceDigest,
    values: [{ fieldId: "email", value: key }, { fieldId: "firstName", value: legalName.firstName }, { fieldId: "lastName", value: legalName.lastName },
      { fieldId: "middleName", value: legalName.middleName }, { fieldId: "roster.livedFirstName", value: livedName === null ? null : livedName.firstName },
      { fieldId: "roster.livedLastName", value: livedName === null ? null : livedName.lastName }, { fieldId: "roster.livedMiddleName", value: livedName === null ? null : livedName.middleName }],
  };
}

export function crmReferenceRows(repositories: AuthorityRepositories, run: RunRecord, retained: boolean): BatchRows | undefined {
  const checkpoint = referenceCheckpoint(repositories, run, retained, { nodeId: "document-rows", contract: ReadCrmDocumentRows });
  if (checkpoint === undefined) return undefined;
  const rows = ReadCrmDocumentRows.output.parse(checkpoint.output.value);
  const sources = referencesFor(run, ONBOARDING_ROSTER_TYPE_ID);
  const input = parseCanonicalInputSnapshot(CrmDocDownloadCanonicalInput, run.input.parsed);
  if (canonicalJsonStringify(rows.sourceDigests) !== canonicalJsonStringify(sources.map(source => source.digest))
    || canonicalJsonStringify(rows.people.map(person => person.subject)) !== canonicalJsonStringify(input.people)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  if (rows.state === "resolved") return undefined;
  return { typeId: ONBOARDING_ROSTER_TYPE_ID, gateId: CRM_DOCUMENT_ROW_CHOICE_GATE_ID, sources, sourceAttempt: checkpoint.attempt,
    checkpointDigest: sha256Hex(canonicalJsonStringify(checkpoint)), pending: rows.people.flatMap(person => {
      if (person.resolution.state === "resolved") return [];
      const legal = person.resolution.candidates[0]?.row.names.legalName;
      return [{ key: person.subject.value, reason: person.resolution.reason, title: legal === undefined ? "Worksheet rows" : `${cellLabel(legal.firstName)} ${cellLabel(legal.lastName)}`,
        candidates: person.resolution.candidates.map(candidate => crmCandidateWire(candidate)) }];
    }),
    complete: selections => ({ schemaHash: deriveSchemaHash(CrmDocumentRowChoiceSchema, "output"),
      value: CrmDocumentRowChoiceSchema.parse({ ...rows, state: "resolved", decision: "selected", people: rows.people.map(person => {
        if (person.resolution.state === "resolved") return person;
        const selected = selections.get(person.subject.value)?.candidate;
        const candidate = person.resolution.candidates.find(item =>
          item.referenceDigest === selected?.referenceDigest && item.row.worksheetId === selected.sheetId && item.row.rowId === selected.rowId);
        if (candidate === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
        return { ...person, resolution: { state: "resolved", selected: candidate } };
      }) }) }),
    choiceRefusal: (key, selected) => rows.people.some(person => person.subject.value === key && person.resolution.state === "resolve-required"
      && person.resolution.candidates.some(item => item.referenceDigest === selected.referenceDigest && item.row.worksheetId === selected.sheetId
        && item.row.rowId === selected.rowId && CrmDocumentRowCandidateSchema.safeParse(item).success)) ? undefined : invalidNameChoice,
  };
}
