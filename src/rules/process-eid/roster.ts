import type { z } from "zod";
import { parseRunWorkbookReference } from "../../models/dashboard/workbooks.js";
import type { SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { MAX_WORKBOOK_TABLE_CELLS } from "../../models/processing/workbooks/read-result.js";
import { ProcessEidRoster, PROCESS_EID_RESULT_COLUMNS, PROCESS_EID_ROSTER_FIELDS, PROCESS_EID_ROSTER_TYPE } from "../../models/workflows/process-eid/roster.js";
import { FingerprintSchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { sha256Hex } from "../validation/sha256.js";

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  throw new Error("Process EID roster cell is not text or a number");
}

function emptyEidMarker(value: string) { return !value || /^(?:pending|requested|not\s*found|n\/?a|new)$/iu.test(value); }

export class ProcessEidRosterLimitError extends Error {}

function captureRows(bounds: readonly SchemaBoundCanonicalValue[]) {
  if (!bounds.length) throw new Error("Select a roster from Spreadsheets");
  const captured = bounds.flatMap(bound => {
    const { request, snapshot } = parseRunWorkbookReference(bound);
    if (!("mode" in request) || request.mode !== "all" || request.typeId !== PROCESS_EID_ROSTER_TYPE
      || PROCESS_EID_ROSTER_FIELDS.some(field => !request.fields.includes(field))) throw new Error("Process EID requires captured all-row roster fields");
    const sourceDigest = FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(bound)));
    return snapshot.rows.map((row, index) => {
      const match = row.matches[0], sheet = snapshot.worksheets.find(value => value.sheetId === match?.sheetId);
      if (!match || !sheet || row.matches.length !== 1 || row.state !== "matched") throw new Error("Process EID roster row identity is ambiguous");
      return { binding: { sourceDigest, workbookId: snapshot.libraryId,
        workbookVersion: snapshot.version, sheetId: match.sheetId, rowId: match.rowId, sheet: sheet.name, sourceOrder: index + 1 }, values: match.values };
    });
  });
  const limit = Math.floor(MAX_WORKBOOK_TABLE_CELLS / PROCESS_EID_RESULT_COLUMNS.length) - 1;
  if (captured.length > limit) {
    throw new ProcessEidRosterLimitError(`The roster has ${captured.length.toLocaleString("en-US")} rows. The results workbook limit is ${limit.toLocaleString("en-US")} rows.`);
  }
  captured.forEach((row, index) => { row.binding.sourceOrder = index + 1; });
  const identities = captured.map(row => canonicalJsonStringify([row.binding.sourceDigest, row.binding.sheetId, row.binding.rowId]));
  if (new Set(identities).size !== identities.length) throw new Error("Process EID roster repeats a captured source row");
  return captured;
}

function transactionPositions(captured: ReturnType<typeof captureRows>) {
  const transactions = new Map<string, number[]>();
  for (const [index, row] of captured.entries()) {
    const transaction = text(row.values.transactionNumber).toUpperCase();
    if (!/^T\d{4,}$/u.test(transaction)) continue;
    const positions = transactions.get(transaction);
    if (!positions) transactions.set(transaction, [index + 1]);
    else if (positions.length === 1) positions.push(index + 1);
  }
  return transactions;
}

export function bindProcessEidRoster(bounds: readonly SchemaBoundCanonicalValue[]): z.output<typeof ProcessEidRoster> {
  const captured = captureRows(bounds);
  const transactions = transactionPositions(captured);
  const rows: z.input<typeof ProcessEidRoster>["rows"] = [], skipped: z.input<typeof ProcessEidRoster>["skipped"] = [];
  for (const [index, row] of captured.entries()) {
    const eid = text(row.values.eid), transactionNumber = text(row.values.transactionNumber).toUpperCase();
    if (/^\d{5,}$/u.test(eid)) {
      skipped.push({ ...row.binding, reason: "assigned-id" });
      continue;
    }
    if (!emptyEidMarker(eid)) throw new Error("Process EID roster has an unrecognized EID value");
    if (!/^T\d{4,}$/u.test(transactionNumber)) {
      skipped.push({ ...row.binding, reason: "invalid-transaction" });
      continue;
    }
    const livedName = text(row.values.livedName) || text(row.values.fullName), legalName = text(row.values.fullName);
    if (!livedName) {
      skipped.push({ ...row.binding, reason: "missing-name" });
      continue;
    }
    const positions = transactions.get(transactionNumber);
    if (!positions) throw new Error("Process EID transaction is missing from the roster index");
    const conflict = positions[0] === index + 1 ? positions[1] : positions[0];
    rows.push({ ...row.binding, livedName, ...(legalName && legalName !== livedName ? { legalName } : {}), transactionNumber,
      conflictRows: conflict === undefined ? [] : [conflict] });
  }
  return ProcessEidRoster.parse({ rows, skipped, hasRows: captured.length > 0 });
}
