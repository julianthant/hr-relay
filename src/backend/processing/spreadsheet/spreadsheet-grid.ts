import JSZip from "jszip";
import { SaxesParser, type SaxesTagNS } from "saxes";

import { Buffer } from "node:buffer";
import { parse as parseCsvSync } from "csv-parse/sync";
import readXlsxFile, { InvalidSpreadsheetError } from "read-excel-file/node";
import { assertSpreadsheetWithinInflateLimit } from "../../../rules/spreadsheets/spreadsheet-inflate-limit.js";

export const CSV_SHEET_NAME = "default";

const XLSX_MEDIA_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
]);

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    return `${String(value.getUTCFullYear()).padStart(4, "0")}-`
      + `${String(value.getUTCMonth() + 1).padStart(2, "0")}-`
      + `${String(value.getUTCDate()).padStart(2, "0")}`;
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  throw new Error(`spreadsheet cell has an unexpected ${typeof value} value the parser did not document`);
}

export async function readArtifactBytes(open: () => Promise<NodeJS.ReadableStream>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await open()) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function padToWidth(rows: readonly (readonly string[])[]): string[][] {
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  return rows.map((row) => {
    const padded = [...row];
    while (padded.length < width) padded.push("");
    return padded;
  });
}

export type SpreadsheetGridResult =
  | Readonly<{ state: "parsed"; sheets: readonly string[]; sheet: string; grid: readonly (readonly string[])[] }>
  | Readonly<{ state: "refused"; code: "unreadable-file" | "unknown-sheet" | "empty-sheet"; message: string }>;


function sheetRelation(tag: SaxesTagNS) {
  const relationId = Object.values(tag.attributes).find(attribute => attribute.local === "id"
    && attribute.uri === "http://schemas.openxmlformats.org/officeDocument/2006/relationships")?.value;
  if (!tag.attributes.name?.value || !relationId) throw new InvalidSpreadsheetError("The XLSX worksheet identity is missing.");
  return relationId;
}

function recordRelationship(tag: SaxesTagNS, worksheetPaths: Map<string, string>) {
  const id = tag.attributes.Id?.value, target = tag.attributes.Target?.value;
  if (!id || !target || worksheetPaths.has(id)) throw new InvalidSpreadsheetError("The XLSX worksheet relationship is invalid.");
  worksheetPaths.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
}

async function validateWorksheets(archive: JSZip) {
  let workbookRoot = false, relationshipsRoot = false;
  const sheetRelations: string[] = [];
  const worksheetPaths = new Map<string, string>();
  for (const file of Object.values(archive.files)) {
    if (file.dir || (!file.name.endsWith(".xml") && !file.name.endsWith(".rels"))) continue;
    let malformed = false;
    const parser = new SaxesParser({ xmlns: true });
    const path: string[] = [];
    parser.on("error", () => { malformed = true; });
    parser.on("opentag", tag => {
      path.push(tag.local);
      if (file.name === "xl/workbook.xml") {
        if (path.length === 1 && tag.local === "workbook") workbookRoot = true;
        if (path.join("/") === "workbook/sheets/sheet") {
          sheetRelations.push(sheetRelation(tag));
        }
      } else if (file.name === "xl/_rels/workbook.xml.rels") {
        if (path.length === 1 && tag.local === "Relationships") relationshipsRoot = true;
        if (path.join("/") === "Relationships/Relationship"
          && tag.attributes.Type?.value === "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet") {
          recordRelationship(tag, worksheetPaths);
        }
      }
    });
    parser.on("closetag", () => { path.pop(); });
    parser.write(await file.async("string")).close();
    if (malformed) throw new InvalidSpreadsheetError("The XLSX contains malformed XML.");
  }
  if (!workbookRoot || !relationshipsRoot) throw new InvalidSpreadsheetError("The XLSX workbook structure is missing.");
  if (sheetRelations.length === 0) return false;
  if (sheetRelations.some(id => {
    const path = worksheetPaths.get(id);
    return path === undefined || archive.file(path) === null;
  })) throw new InvalidSpreadsheetError("The XLSX worksheet relationship is missing its worksheet.");
  return true;
}

async function xlsxGrid(bytes: Buffer, requested: string | undefined): Promise<SpreadsheetGridResult> {
  let archive: JSZip;
  try {
    await assertSpreadsheetWithinInflateLimit(bytes);
    archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
  }
  catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    const invalid = new InvalidSpreadsheetError("The XLSX archive is malformed.");
    invalid.cause = cause;
    throw invalid;
  }
  if (!await validateWorksheets(archive)) return { state: "refused", code: "unreadable-file", message: "workbook declares no worksheets" };
  const workbook = await readXlsxFile(bytes);
  const sheets = workbook.map((entry) => entry.sheet);
  if (sheets.length === 0) {
    return { state: "refused", code: "unreadable-file", message: "workbook declares no worksheets" };
  }
  const selected = requested === undefined
    ? workbook[0]
    : workbook.find((entry) => entry.sheet === requested);
  if (selected === undefined) {
    return {
      state: "refused",
      code: "unknown-sheet",
      message: `worksheet ${JSON.stringify(requested)} is not in this workbook (${sheets.join(", ")})`,
    };
  }
  const grid = padToWidth(selected.data.map(row => row.map(cellText)));
  return { state: "parsed", sheets, sheet: selected.sheet, grid };
}

export async function parseSpreadsheetGrid(input: Readonly<{
  bytes: Buffer;
  artifactId: string;
  mediaType: string;
  sheet?: string | undefined;
}>): Promise<SpreadsheetGridResult> {
  const { bytes } = input;
  if (bytes.byteLength === 0) {
    return { state: "refused", code: "unreadable-file", message: `artifact ${input.artifactId} is empty` };
  }

  const isXlsx = XLSX_MEDIA_TYPES.has(input.mediaType)
    || (bytes[0] === 0x50 && bytes[1] === 0x4b);

  let sheets: string[];
  let sheet: string;
  let grid: string[][];

  if (isXlsx) {
    const result = await xlsxGrid(bytes, input.sheet);
    if (result.state === "refused") return result;
    return checkedGrid(result);
  } else {
    sheets = [CSV_SHEET_NAME];
    if (input.sheet !== undefined && input.sheet !== CSV_SHEET_NAME) {
      return { state: "refused", code: "unknown-sheet", message: `a CSV has one sheet, named ${CSV_SHEET_NAME}` };
    }
    sheet = CSV_SHEET_NAME;
    const parsed: unknown = parseCsvSync(bytes, {
      bom: true,
      relax_quotes: false,
      skip_empty_lines: false,
      columns: false,
    });
    if (!Array.isArray(parsed)) {
      return { state: "refused", code: "unreadable-file", message: "CSV did not parse to rows" };
    }
    grid = padToWidth(parsed.map((row) => (Array.isArray(row) ? row.map((cell) => cellText(cell)) : [])));
  }

  return checkedGrid({ state: "parsed", sheets, sheet, grid });
}

function checkedGrid({ sheets, sheet, grid }: Extract<SpreadsheetGridResult, { state: "parsed" }>): SpreadsheetGridResult {
  if (grid.length === 0 || grid.every((row) => row.every((cell) => cell.trim().length === 0))) {
    return { state: "refused", code: "empty-sheet", message: `worksheet ${JSON.stringify(sheet)} has no rows` };
  }

  return { state: "parsed", sheets, sheet, grid };
}
