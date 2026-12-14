import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import type { ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../models/dashboard/xlsx-export.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import readXlsxFile from "read-excel-file/node";
import writeXlsxFile from "write-excel-file/node";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { WorkbookTableSchema } from "../../../models/processing/workbooks/read-result.js";
import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, type Fingerprint } from "../../../rules/identity/ids.js";
import type { ArtifactOutboxStorageRecord } from "../sqlite/storage-records.js";

import { ArtifactSinkConflictError, type ArtifactSink, type ArtifactSinkProjectionRequest } from "./artifact-sink.js";

const SHEET_HEADER = ["stableKey", "keyValues", "record", "projectedAt"] as const;
const JournalRowSchema = z.tuple([FingerprintSchema, z.string().min(1), z.string().min(1), IsoInstantSchema]);
const JournalSchema = z.tuple([z.tuple([
  z.literal(SHEET_HEADER[0]), z.literal(SHEET_HEADER[1]), z.literal(SHEET_HEADER[2]), z.literal(SHEET_HEADER[3]),
])]).rest(JournalRowSchema);
type JournalRow = z.output<typeof JournalRowSchema>;

function contentSha256(bytes: Uint8Array): Fingerprint {
  return FingerprintSchema.parse(createHash("sha256").update(bytes).digest("hex"));
}

type WorkbookBytes = Readonly<{ present: true; bytes: Buffer }> | Readonly<{ present: false }>;

async function readWorkbookBytes(path: string): Promise<WorkbookBytes> {
  try {
    return { present: true, bytes: await readFile(path) };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { present: false };
    throw error;
  }
}

async function readRows(bytes: Buffer): Promise<JournalRow[]> {
  const workbook = await readXlsxFile(bytes);
  const first = workbook[0];
  if (first === undefined) throw new Error("retention-workbook-journal-missing");
  const parsed = JournalSchema.safeParse(first.data);
  if (!parsed.success) throw new Error("retention-workbook-journal-invalid", { cause: parsed.error });
  const [, ...rows] = parsed.data;
  return rows;
}

export type PublicationFaultPoint = "before-stage" | "after-stage" | "after-stage-sync" | "after-prepare" | "before-replace" | "after-replace" | "after-directory-sync";
type RetentionOptions = Readonly<{ workbookPath: string | ((row: ArtifactOutboxStorageRecord) => string); artifacts: ContentAddressedArtifactWriter;
  view?: (records: readonly Readonly<{ payload: JsonValue; projectedAt: string }>[]) => z.output<typeof WorkbookTableSchema>;
  fault?: (point: PublicationFaultPoint) => void | Promise<void>;
}>;

export function createXlsxRetentionSink(options: RetentionOptions): ArtifactSink {
  const pathFor = (row: ArtifactOutboxStorageRecord) => typeof options.workbookPath === "string" ? options.workbookPath : options.workbookPath(row);
  return Object.freeze({
    sinkId: "xlsx-retention",
    async writerLockPath(row: ArtifactOutboxStorageRecord) {
      const workbookPath = pathFor(row);
      await mkdir(dirname(workbookPath), { recursive: true });
      return join(await realpath(dirname(workbookPath)), `.${basename(workbookPath)}.writer.lock`);
    },
    async project(request: ArtifactSinkProjectionRequest) {
      const workbookPath = pathFor(request.row);
      const { intended, stored } = await readDestination(request, workbookPath, options);
      if (stored.present) {
        if (request.previousArtifact === undefined) throw new Error("generated-artifact-previous-version-unavailable");
        await verifyRetained(options.artifacts, request.previousArtifact, stored.bytes);
      }
      return upsertWorkbook(options, request, { workbookPath, intended, stored });
    },
  });
}

async function composeWorkbook(rows: readonly JournalRow[], view?: (records: readonly Readonly<{ payload: JsonValue; projectedAt: string }>[]) => z.output<typeof WorkbookTableSchema>): Promise<Buffer> {
  const sheet = [
    [...SHEET_HEADER].map((header) => ({ value: header })),
    ...rows.map((cells) => cells.map((cell) => ({ value: cell }))),
  ];
  const table = view === undefined ? undefined : WorkbookTableSchema.parse(view(rows.map(row => ({
    payload: JsonValueSchema.parse(JSON.parse(row[2])), projectedAt: IsoInstantSchema.parse(row[3]),
  }))));
  const written = table === undefined ? writeXlsxFile(sheet) : writeXlsxFile([
    { sheet: "Relay journal", data: sheet },
    { sheet: table.name, data: [table.columns.map(value => ({ value })),
      ...table.rows.map(row => row.values.map(value => value === null || value === "" ? null : { value, ...(typeof value === "string" ? { format: "@" } : {}) }))] },
  ]);
  const buffer: unknown = await written.toBuffer();
  if (!Buffer.isBuffer(buffer)) throw new Error("write-excel-file returned a non-Buffer workbook");
  return buffer;
}

type WorkbookUpdate = { workbookPath: string; intended: JournalRow; stored: WorkbookBytes };

async function readDestination(request: ArtifactSinkProjectionRequest, workbookPath: string, options: RetentionOptions) {
  const { row, head } = request;
  const lockPath = join(await realpath(dirname(workbookPath)), `.${basename(workbookPath)}.writer.lock`);
  if (request.lockPath !== lockPath) throw new Error("retention-workbook-destination-changed");
  const stored = await readWorkbookBytes(workbookPath);
  if (stored.present && (await lstat(workbookPath)).isSymbolicLink()) throw new ArtifactSinkConflictError({
    sinkId: row.sinkId, message: "generated-artifact-symlink-destination-conflict",
  });

  if (head === undefined && stored.present) {
    throw new ArtifactSinkConflictError({
      sinkId: "xlsx-retention",
      message: `a workbook already exists at ${workbookPath} with no recorded head; this projector `
        + "cannot prove it owns those bytes and will not write over them",
      actualSha256: contentSha256(stored.bytes),
    });
  }
  if (head !== undefined && !stored.present) {
    throw new ArtifactSinkConflictError({
      sinkId: "xlsx-retention",
      message: `the recorded head names content ${head.contentSha256} but no workbook exists at `
        + `${workbookPath}; someone removed or moved the file this projector last wrote`,
      recordedSha256: head.contentSha256,
    });
  }

  const intended: JournalRow = [
    row.stableKeyFingerprint,
    canonicalJsonStringify(row.keyValues),
    canonicalJsonStringify(row.payload.value),
    row.createdAt,
  ];

  await checkHead(request, options, { workbookPath, intended, stored });
  return { intended, stored };
}

async function checkHead({ row, head }: ArtifactSinkProjectionRequest, options: RetentionOptions,
  { workbookPath, intended, stored }: WorkbookUpdate) {
  if (stored.present && head !== undefined) {
    const actual = contentSha256(stored.bytes);
    if (actual !== head.contentSha256) {
      const pendingPath = `${workbookPath}.pending-${String(row.outboxId)}.xlsx`;
      const pendingBytes = await composeWorkbook([intended], options.view);
      let published = false;
      try {
        await writeFile(pendingPath, pendingBytes, { flag: "wx", mode: 0o600 });
        published = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      throw new ArtifactSinkConflictError({
        sinkId: "xlsx-retention",
        message: `workbook ${workbookPath} does not hash to the recorded head (recorded `
          + `${head.contentSha256}, actual ${actual}); the operator or another process changed it, `
          + (published ? `and the intended update is preserved at ${pendingPath}`
            : `and the companion path is already occupied at ${pendingPath}`),
        recordedSha256: head.contentSha256,
        actualSha256: actual,
        ...(published ? { preservedPendingPath: pendingPath } : {}),
      });
    }
  }
}

async function verifyRetained(artifacts: ContentAddressedArtifactWriter, artifact: ArtifactRef, bytes: Buffer) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of await artifacts.open(artifact)) {
    if (!(chunk instanceof Uint8Array)) throw new Error("generated-artifact-non-byte-readback");
    length += chunk.byteLength;
    if (length > bytes.length) throw new Error("generated-artifact-readback-size-conflict");
    chunks.push(Buffer.from(chunk));
  }
  if (!Buffer.concat(chunks).equals(bytes) || artifact.bytes !== bytes.length || artifact.sha256 !== contentSha256(bytes)
    || artifact.mediaType !== OPERATOR_XLSX_MEDIA_TYPE) throw new Error("generated-artifact-readback-conflict");
  return artifact;
}

async function upsertWorkbook(options: RetentionOptions, request: ArtifactSinkProjectionRequest, update: WorkbookUpdate) {
  const { stored, intended } = update;
  const existingRows = stored.present ? await readRows(stored.bytes) : [];
  const upserted = new Map<Fingerprint, JournalRow>();
  for (const cells of existingRows) {
    const key = cells[0];
    if (upserted.has(key)) throw new Error("retention-workbook-journal-duplicate-stable-key");
    upserted.set(key, cells);
  }
  const current = upserted.get(intended[0]);
  if (current !== undefined
    && current[1] === intended[1] && current[2] === intended[2]) {
    if (!stored.present) {
      throw new Error("retention upsert found an existing row without existing bytes; impossible state");
    }

    if (request.previousArtifact === undefined) throw new Error("generated-artifact-previous-version-unavailable");
    const artifact = request.previousArtifact;
    request.prepare(artifact);
    return Object.freeze({ contentSha256: contentSha256(stored.bytes), artifact });
  }

  upserted.set(intended[0], intended);
  const nextBytes = await composeWorkbook([...upserted.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, cells]) => cells), options.view);
  const artifact = await verifyRetained(options.artifacts,
    await options.artifacts.put(nextBytes, { mediaType: OPERATOR_XLSX_MEDIA_TYPE }), nextBytes,
  );
  return replaceWorkbook(options, request, update, { nextBytes, artifact });
}

async function replaceWorkbook(options: RetentionOptions, request: ArtifactSinkProjectionRequest,
  { workbookPath, stored }: WorkbookUpdate, { nextBytes, artifact }: { nextBytes: Buffer; artifact: ArtifactRef }) {
  const { row } = request;
  await mkdir(dirname(workbookPath), { recursive: true });
  const tempPath = `${workbookPath}.tmp-${String(row.outboxId)}`;
  request.prepare(artifact);
  await options.fault?.("after-prepare");
  await options.fault?.("before-stage");
  await writeFile(tempPath, nextBytes, { flag: "wx" });
  await options.fault?.("after-stage");
  const tempHandle = await open(tempPath, "r+");
  try {
    await tempHandle.sync();
  } finally {
    await tempHandle.close();
  }
  await options.fault?.("after-stage-sync");
  if (!(await readFile(tempPath)).equals(nextBytes)) throw new Error("generated-artifact-staged-bytes-conflict");
  await options.fault?.("before-replace");
  const beforeReplace = await readWorkbookBytes(workbookPath);
  if (beforeReplace.present !== stored.present || (beforeReplace.present && stored.present && !beforeReplace.bytes.equals(stored.bytes))) {
    throw new ArtifactSinkConflictError({ sinkId: row.sinkId, message: "generated-artifact-destination-changed-before-replace" });
  }
  request.assertPrepared(artifact);
  await rename(tempPath, workbookPath);
  await options.fault?.("after-replace");
  const directoryHandle = await open(dirname(workbookPath), "r");
  try {
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
  await options.fault?.("after-directory-sync");
  if (!(await readFile(workbookPath)).equals(nextBytes)) throw new ArtifactSinkConflictError({ sinkId: row.sinkId, message: "generated-artifact-published-bytes-conflict" });
  return Object.freeze({ contentSha256: contentSha256(nextBytes), artifact });
}
