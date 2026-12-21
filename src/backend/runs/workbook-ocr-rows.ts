import type { RunRecord } from "../../models/run/record.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import { OcrCanonicalInputSchema } from "../../models/workflows/ocr/input.js";
import { OCR_ROSTER_TYPE_ID } from "../../models/workflows/ocr/roster.js";
import { StandaloneOcrCanonicalValue } from "../../models/workflows/standalone-ocr/input.js";
import { bindOcrRoster, ocrRosterNameUsable } from "../../rules/spreadsheets/ocr-roster.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import type { BatchRows } from "./workbook-references.js";
import { references, worksheetCandidate } from "./workbook-sources.js";

const invalidNameChoice = "This row's name cells are invalid. Correct the worksheet or choose another row.";

export function ocrReferenceRows(run: RunRecord): Omit<BatchRows, "gateId" | "complete"> | undefined {
  const { workflow } = run.envelope;
  const canonical = run.input.parsed.value;
  if (canonical === null || typeof canonical !== "object" || !Object.hasOwn(canonical, "rosterChoice")) return undefined;
  const schema = workflow.startsWith("emergency-contact") ? EmergencyContactInputSchema
    : workflow.startsWith("standalone-ocr") ? StandaloneOcrCanonicalValue : OcrCanonicalInputSchema;
  const input = schema.parse(canonical);
  if (input.rosterChoice === "not-required") return undefined;
  if (input.roster === null) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const sources = references(run).filter(reference => reference.value.request.typeId === OCR_ROSTER_TYPE_ID);
  const { roster, conflicts } = bindOcrRoster(sources.map(source => source.bound), input.roster.readAt);
  if (conflicts.size === 0 || canonicalJsonStringify(roster) !== canonicalJsonStringify(input.roster)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const pending = [...conflicts].map(([key, rows]) => ({ key, reason: "row-ambiguous" as const, title: "Employee roster rows",
    candidates: rows.map(row => worksheetCandidate(sources, row)) }));
  return { typeId: OCR_ROSTER_TYPE_ID, sources, pending, sourceAttempt: run.envelope.attempt,
    checkpointDigest: sha256Hex(canonicalJsonStringify(run.input.parsed)),
    choiceRefusal: (_key, candidate) =>
      ocrRosterNameUsable(candidate.values.find(cell => cell.fieldId === "fullName")?.value ?? null) ? undefined : invalidNameChoice };
}
