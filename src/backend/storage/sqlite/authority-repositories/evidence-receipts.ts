import { timelineCheckpointReference } from "../../../../models/events/timeline.js";
import { StoredOcrExtractionSchema } from "../../../../models/ocr/stored-extraction.js";
import { deriveCheckpointOutputDigest } from "../../../../models/run/result.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../../models/trust/evidence.js";
import { RunCheckpointRecordSchema, checkpointRecordKey } from "../../../../models/workflow/checkpoint.js";
import { OcrPageReadingSchema } from "../../../../models/workflows/ocr/page-accounting.js";
import { deriveStableUuid } from "../../../../rules/identity/identifiers.js";
import { RunIdSchema } from "../../../../rules/identity/ids.js";
import { localDatePart } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { extractedArtifactFromRow } from "../extracted-artifact-row.js";
import { CURRENT_RUN_SETTLEMENT_SQL, runSettlementContext } from "../run-settlement-row.js";
import type { AuthorityConnection, AuthorityNativeOperations } from "./connection.js";

type EvidenceConnection = Pick<AuthorityConnection, "appendTimelineEvent" | "authorityWrite" | "now" | "parseNativeRow" | "prepare" | "reused" | "readRecord"> & Readonly<{
  nativeOperations: Pick<AuthorityNativeOperations, "assertRefreshedReceiptSettlement" | "readRunSettlementRow" | "runCheckpoints">;
}>;
type EvidenceReceiptRepositories = Pick<AuthorityRepositories, "evidenceReceipts" | "ocrExtractions" | "runCheckpoints">;

function insertOcrExtraction(connection: EvidenceConnection, input: unknown) {
  const reading = OcrPageReadingSchema.parse(input);
  const stored = StoredOcrExtractionSchema.parse({ ...reading, binding: "source-bound" });
  const record = stored.extraction, key = stored.extractionId;
  const json = canonicalJsonStringify(stored);
  return connection.authorityWrite("artifacts", () => {
    const existing = connection.readRecord("artifacts", key, StoredOcrExtractionSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) {
        throw new Error("ocr-extraction-replay-conflict");
      }
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO artifacts
                (id, kind, version, form_type, source_sha256, source_page, page_kind, page_fingerprint, source_kind, payload_json, created_at)
              VALUES (?, 'extracted', 1, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
      key, record.formType, record.sourceSha256, record.sourcePage,
      record.pageKind, record.pageFingerprint, record.source.kind, json, record.readAt,
    );
    return { result: Object.freeze({ state: "inserted" as const, record: stored }), changes: sqliteChanges(result.changes) };
  });
}

function insertEvidenceReceipt(connection: EvidenceConnection, input: unknown) {
  const record = RunEvidenceReceiptSchema.parse(input);
  const json = canonicalJsonStringify(record);
  const settlement = connection.nativeOperations.readRunSettlementRow(record.runId);
  if (settlement === undefined) throw new Error("receipt-current-settlement-unavailable");
  const terminal = runSettlementContext(settlement);
  connection.nativeOperations.assertRefreshedReceiptSettlement(record,settlement);
  return connection.authorityWrite("run_receipts", () => {
    const existing = connection.readRecord("run_receipts", record.receiptId, RunEvidenceReceiptSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) {
        throw new Error(`evidence receipt ${record.receiptId} already exists with different content`);
      }
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO run_receipts
                (id, run_id, settlement_version, workflow, attempt, result, confidence, failure_id, payload_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
      record.receiptId, record.runId, terminal.version, record.workflowId, record.attempt,
      record.result, record.confidence,
      record.failure.state === "present" ? record.failure.value : null,
      json, record.generatedAt,
    );
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}

function findCurrentReceipt(connection: EvidenceConnection, runId: string) {
  const row = connection.prepare(`
            SELECT receipt.* FROM run_receipts receipt JOIN run_results settlement ON settlement.run_id=receipt.run_id
              AND settlement.settlement_version=receipt.settlement_version JOIN runs run ON run.id=settlement.run_id
            WHERE receipt.run_id=? AND ${CURRENT_RUN_SETTLEMENT_SQL}
          `).get(RunIdSchema.parse(runId));
  if (row === undefined) return undefined;
  return connection.parseNativeRow("run_receipts",row,RunEvidenceReceiptSchema);
}

function findCurrentReceipts(connection: EvidenceConnection, runIds: readonly string[]): ReadonlyMap<string, RunEvidenceReceipt> {
  const found = new Map<string, RunEvidenceReceipt>();
  if (runIds.length === 0) return found;
  const rows = connection.reused.prepare(`
            SELECT receipt.* FROM run_receipts receipt JOIN run_results settlement ON settlement.run_id=receipt.run_id
              AND settlement.settlement_version=receipt.settlement_version JOIN runs run ON run.id=settlement.run_id
            WHERE receipt.run_id IN (SELECT value FROM json_each(?)) AND ${CURRENT_RUN_SETTLEMENT_SQL}
          `).all(JSON.stringify(runIds.map(runId => RunIdSchema.parse(runId))));
  for (const row of rows) {
    const receipt = connection.parseNativeRow("run_receipts", row, RunEvidenceReceiptSchema);
    if (found.has(receipt.runId)) throw new Error("run-current-receipt-ambiguous");
    found.set(receipt.runId, receipt);
  }
  return found;
}

function insertRunCheckpoint(connection: EvidenceConnection, input: unknown) {
  const record = RunCheckpointRecordSchema.parse(input);
  const claimGeneration = record.claimGeneration;
  const json = canonicalJsonStringify(record);
  const recordKey = checkpointRecordKey(record);
  return connection.authorityWrite("run_checkpoints", () => {
    const existing = connection.readRecord("run_checkpoints", recordKey, RunCheckpointRecordSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) {
        throw new Error(`run checkpoint ${recordKey} already exists with different content`);
      }
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO run_checkpoints
                (id, workflow, item_id, node_id, attempt, claim_generation, run_id, output_digest, payload_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
      recordKey, record.workflowId, record.itemId, record.nodeId,
      record.attempt, claimGeneration, record.runId, deriveCheckpointOutputDigest(record.output), json, record.writtenAt,
    );
    const now = connection.now();
    connection.appendTimelineEvent({ schemaVersion: 1,
      eventId: deriveStableUuid("timeline-checkpoint-recorded", recordKey),
      workflow: record.workflowId, scope: { kind: "run", runId: record.runId },
      occurredAt: record.writtenAt, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
      source: { kind: "native" }, payload: { kind: "checkpoint-recorded", runId: record.runId,
        workflow: record.workflowId, attempt: record.attempt, claimGeneration,
        checkpoint: timelineCheckpointReference(record) },
    });
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}

export function createEvidenceReceiptRepositories(connection: EvidenceConnection): EvidenceReceiptRepositories {
  return {
    ocrExtractions: Object.freeze({
      insert: (input: unknown) => insertOcrExtraction(connection, input),
      get: (extractionId: string) =>
        connection.readRecord("artifacts", extractionId, StoredOcrExtractionSchema),
      findBySource: (sourceSha256: string) => connection.prepare(`
          SELECT * FROM artifacts WHERE kind='extracted' AND source_sha256 = ? ORDER BY source_page, id
        `).all(sourceSha256).map((row) =>
        extractedArtifactFromRow(row)),
    }),
    evidenceReceipts: Object.freeze({
      insert: (input: unknown) => insertEvidenceReceipt(connection, input),
      get: (receiptId: string) => connection.readRecord("run_receipts", receiptId, RunEvidenceReceiptSchema),
      listByRun: (runId: string) => connection.prepare(`
          SELECT * FROM run_receipts WHERE run_id = ? ORDER BY id
        `).all(RunIdSchema.parse(runId)).map((row) =>
        connection.parseNativeRow("run_receipts",row,RunEvidenceReceiptSchema)),
      findByRun: (runId: string) => findCurrentReceipt(connection, runId),
      findByRuns: (runIds: readonly string[]) => findCurrentReceipts(connection, runIds),
    }),
    runCheckpoints: Object.freeze({
      insert: (input: unknown) => insertRunCheckpoint(connection, input),
      ...connection.nativeOperations.runCheckpoints,
    }),
  };
}
