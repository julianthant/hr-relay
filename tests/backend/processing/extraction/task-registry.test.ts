import { ocrModule } from "../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { PNG } from "pngjs";
import { describe,it,vi } from "vitest";
import { extractPdfPagesTask,extractSpreadsheetTask } from "../../../../src/backend/processing/extraction/task-registry.js";
import { redactObservedDataPoints } from "../../../../src/backend/logs/observed-data.js";
import { ArtifactRefSchema } from "../../../../src/models/artifacts/artifacts.js";
import { ExtractPdfPagesOutputSchema, PDF_PAGE_LIMIT } from "../../../../src/models/processing/extraction/extract-pdf-pages.js";
import { ERROR_CATALOG, failureCodeFromTaskCode } from "../../../../src/models/failures/error-catalog.js";
import {
ExtractSpreadsheetOutputSchema,
type ExtractSpreadsheetOutput,
} from "../../../../src/models/processing/extraction/extract-spreadsheet.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import type { ContentAddressedArtifactWriter } from "../../../../src/workflow-kit/artifacts.js";
import { createTaskProvenanceCollector } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

const CSV = "text/csv";
type ArtifactReference = ReturnType<typeof ArtifactRefSchema.parse>;
type ExtractPdfPagesOutput = ReturnType<typeof ExtractPdfPagesOutputSchema.parse>;
type TaskResult<Output, Metadata extends object> =
  | (Readonly<{ outcome: "success"; output: Output }> & Metadata)
  | (Readonly<{ outcome: "failure"; failure: Readonly<{ code: string; message: string }> }> & Metadata);

function artifactFor(bytes: Buffer, mediaType: string) {
  return ArtifactRefSchema.parse({
    id: "11111111-2222-4333-8444-555555555555",
    sha256: sha256Hex(bytes.toString("base64")),
    bytes: bytes.byteLength,
    mediaType,
  });
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

async function runSpreadsheet(
  csv: string,
  options: Readonly<{ sheet?: string; headerRowIndex?: number }> = {},
): Promise<TaskResult<ExtractSpreadsheetOutput, Readonly<{ facts: unknown[]; opened: unknown[]; artifact: ArtifactReference }>>> {
  const bytes = Buffer.from(csv, "utf8");
  const artifact = artifactFor(bytes, CSV);
  const opened: unknown[] = [];
  const facts: unknown[] = [];
  const ctx = {
    artifacts: {
      open: (reference: unknown) => {
        opened.push(reference);
        return Promise.resolve(Readable.from([bytes]));
      },
      put: () => { throw new Error("spreadsheet extraction must not write artifacts"); },
    } satisfies ContentAddressedArtifactWriter,
    fail,
    recordData: (point: unknown) => { facts.push(point); },
  };
  try {
    const output = ExtractSpreadsheetOutputSchema.parse(await extractSpreadsheetTask.impl.run({
      input: { artifact, ...options },
      ctx: ctx as never,
    }));
    return { outcome: "success" as const, output, facts, opened, artifact };
  } catch (error) {
    const caught = error as Error & { code?: string };
    if (caught.code === undefined) throw error;
    return { outcome: "failure" as const, failure: { code: caught.code, message: caught.message }, facts, opened, artifact };
  }
}

function buildPdf(pageCount = 1): Buffer {
  const objects: string[] = [];
  const pageObjects = Array.from({ length: pageCount }, (_, index) => index + 5);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [" + pageObjects.map(number => `${String(number)} 0 R`).join(" ") + "] /Count " + String(pageCount) + " >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const stream = "BT /F1 24 Tf 72 700 Td (Fixture Page) Tj ET";
  objects[4] = "<< /Length " + String(stream.length) + " >>\nstream\n"
    + stream + "\nendstream";
  for (const number of pageObjects) {
    objects[number] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]"
      + " /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>";
  }
  return encodePdf(objects.slice(1));
}

function buildJbig2Pdf(): Buffer {
  // An 8×8 bitmap with a black left half, encoded as a JBIG2 generic region using MMR.
  const image = Buffer.from(
    "000000013000010000001300000008000000080000000000000000000000"
    + "000000022600010000001a00000008000000080000000000000000000126affffff0010010",
    "hex",
  );
  const stream = "q 8 0 0 8 0 0 cm /Scan Do Q";
  return encodePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 8 8]"
      + " /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1"
      + ` /Filter /JBIG2Decode /Length ${String(image.length)} >>\nstream\n${image.toString("latin1")}\nendstream`,
  ]);
}

function encodePdf(objects: readonly string[]): Buffer {
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += String(index + 1) + " 0 obj\n" + object + "\nendobj\n";
    return offset;
  });
  const xrefOffset = pdf.length;
  const size = String(objects.length + 1);
  pdf += "xref\n0 " + size + "\n0000000000 65535 f \n";
  for (const offset of offsets) {
    pdf += String(offset).padStart(10, "0") + " 00000 n \n";
  }
  pdf += "trailer\n<< /Size " + size + " /Root 1 0 R >>\n"
    + "startxref\n" + String(xrefOffset) + "\n%%EOF\n";
  return Buffer.from(pdf, "latin1");
}

async function runPdf(
  bytes: Buffer,
  toPage?: number,
): Promise<TaskResult<ExtractPdfPagesOutput, Readonly<{
  writes: { bytes: Buffer; mediaType: string }[];
  facts: unknown[];
  opened: unknown[];
  document: ArtifactReference;
}>>> {
  const document = artifactFor(bytes, "application/pdf");
  const descriptor = ocrModule.descriptor;
  const node = descriptorRuntimeNodes(descriptor).find(node => node.kind === "task" && node.uses.id === extractPdfPagesTask.contract.id);
  assert.ok(node?.kind === "task");
  const provenance = createTaskProvenanceCollector({ descriptor,
    execution: { runId: "11111111-2222-4333-8444-555555555555", traceId: "oc-000000-1111", attempt: 1,
      workflowId: descriptor.id, nodeId: node.id, taskId: node.uses.id },
    upstreamEvidence: { checkpoints: [] }, clock: manualClock(new Date("2026-11-02T00:00:00.000Z")),
    onRecord: batch => { redactObservedDataPoints(extractPdfPagesTask.contract.id, batch.points); },
  });
  const writes: { bytes: Buffer; mediaType: string }[] = [];
  const facts: unknown[] = [];
  const outputRef = ArtifactRefSchema.parse({
    id: "22222222-2222-4222-8222-222222222222",
    sha256: "ab".repeat(32),
    bytes: 1,
    mediaType: "image/png",
  });
  const opened: unknown[] = [];
  const ctx = {
    artifacts: {
      open: (reference: unknown) => {
        opened.push(reference);
        return Promise.resolve(Readable.from([bytes]));
      },
      // In-memory observation of the renderer output only; this does not prove persistence.
      put: async (source: Uint8Array | Readable, metadata: { mediaType: string }) => {
        const rendered = Buffer.from(source as Uint8Array);
        writes.push({ bytes: rendered, mediaType: metadata.mediaType });
        return ArtifactRefSchema.parse({ ...outputRef, bytes: rendered.byteLength });
      },
    },
    fail,
    recordData: (point: Parameters<typeof provenance.recordData>[0]) => { facts.push(point); provenance.recordData(point); },
  };
  try {
    const output = ExtractPdfPagesOutputSchema.parse(await extractPdfPagesTask.impl.run({
      input: { document, ...(toPage === undefined ? {} : { toPage }) },
      ctx: ctx as never,
    }));
    provenance.finalizeRead(output);
    return { outcome: "success" as const, output, writes, facts, opened, document };
  } catch (error) {
    const caught = error as Error & { code?: string };
    if (caught.code === undefined) throw error;
    return { outcome: "failure" as const, failure: { code: caught.code, message: caught.message }, writes, facts, opened, document };
  }
}

describe("extraction task wrappers", () => {
  it("returns selected spreadsheet facts and records the public header/row counts", async () => {
    const result = await runSpreadsheet(
      "Preamble,\nEmployee ID#,Effective Date\n10800000,07/01/2026\n",
    );
    if (result.outcome !== "success") throw new Error(`expected spreadsheet output, received ${result.failure.code}`);

    assert.equal(result.output.sheet, "default");
    assert.equal(result.output.headerRowIndex, 1);
    assert.deepEqual(result.output.rows, [["10800000", "07/01/2026"]]);
    assert.equal(result.output.skippedRows, 2);
    assert.deepEqual(result.opened, [result.artifact]);
    assert.deepEqual(result.facts, [[
      { direction: "read", field: "sheet", value: "default" },
      { direction: "read", field: "headerRowIndex", value: 1 },
      { direction: "read", field: "columnCount", value: 2 },
      { direction: "read", field: "rowCount", value: 1 },
    ]]);
  });

  it("refuses an unknown sheet without recording a successful read", async () => {
    const missing = await runSpreadsheet("Employee ID#,Full Name\n10800000,Avery\n", { sheet: "Missing" });
    if (missing.outcome !== "failure") throw new Error("expected unknown-sheet refusal");
    assert.equal(missing.failure.code, "unknown-sheet");
    assert.equal(missing.failure.message, "a CSV has one sheet, named default");
    assert.deepEqual(missing.facts, []);
  });

  it("refuses an invalid explicit header instead of clamping and recording facts", async () => {
    const row = await runSpreadsheet("Employee ID#,Full Name\n10800000,Avery\n", { headerRowIndex: 9 });
    if (row.outcome !== "failure") throw new Error("expected invalid-header-selection refusal");
    assert.equal(row.failure.code, "invalid-header-selection");
    assert.match(row.failure.message, /row 9 is beyond the 2 rows/u);
    assert.deepEqual(row.facts, []);
  });

  it("returns the selected PDF page and its rendered PNG bytes", async () => {
    const rendered = await runPdf(buildPdf());
    if (rendered.outcome !== "success") throw new Error(`expected rendered output, received ${rendered.failure.code}`);

    assert.equal(rendered.output.pageCount, 1);
    assert.deepEqual(rendered.output.pages.map((page) => page.sourcePage), [1]);
    assert.equal(rendered.output.pages[0]?.image.mediaType, "image/png");
    assert.deepEqual(rendered.opened, [rendered.document]);
    assert.equal(rendered.writes.length, 1);
    assert.equal(rendered.writes[0]?.mediaType, "image/png");
    const pngBytes = rendered.writes[0]?.bytes;
    assert.ok(pngBytes !== undefined);
    assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.deepEqual(rendered.facts, [[
      { direction: "read", field: "pageCount", value: 1 },
      { direction: "read", field: "pages", value: rendered.output.pages },
    ]]);
  });

  it("loads the installed JBIG2 WASM and renders the scan pixels", async () => {
    const readFile = vi.spyOn(fs, "readFile");
    try {
      const rendered = await runPdf(buildJbig2Pdf());
      if (rendered.outcome !== "success") throw new Error(`expected rendered scan, received ${rendered.failure.code}`);

      const wasmPaths = readFile.mock.calls.flatMap(([path]) =>
        typeof path === "string" && path.endsWith("/jbig2.wasm") ? [path] : []);
      assert.ok(wasmPaths.some(path => isAbsolute(path)), "expected JBIG2 WASM to be read from a filesystem path");

      assert.equal(rendered.writes.length, 1);
      const pngBytes = rendered.writes[0]?.bytes;
      assert.ok(pngBytes);
      const { width, height, data } = PNG.sync.read(pngBytes);
      assert.deepEqual([width, height], [16, 16]);
      const middleRow = 8 * width * 4;
      assert.deepEqual([...data.subarray(middleRow + 4 * 4, middleRow + 5 * 4)], [0, 0, 0, 255]);
      assert.deepEqual([...data.subarray(middleRow + 12 * 4, middleRow + 13 * 4)], [255, 255, 255, 255]);
    } finally {
      readFile.mockRestore();
    }
  });

  it("refuses a page range past the PDF without writing bytes or recording facts", async () => {
    const refused = await runPdf(buildPdf(), 2);
    if (refused.outcome !== "failure") throw new Error("expected page-out-of-range refusal");
    assert.equal(refused.failure.code, "page-out-of-range");
    assert.match(refused.failure.message, /pages 1–2 were requested but the document has 1/u);
    assert.equal(refused.writes.length, 0);
    assert.deepEqual(refused.facts, []);
  });

  it("refuses a PDF over the page limit before rendering or recording facts", async () => {
    const refused = await runPdf(buildPdf(PDF_PAGE_LIMIT + 1));
    if (refused.outcome !== "failure") throw new Error("expected too-many-pages refusal");
    assert.equal(refused.failure.code, "too-many-pages");
    assert.equal(failureCodeFromTaskCode(refused.failure.code) in ERROR_CATALOG, true);
    assert.equal(refused.writes.length, 0);
    assert.deepEqual(refused.facts, []);
  });
});
