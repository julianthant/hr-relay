import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createWorkbookLibraryRepository } from "../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { WORKBOOK_LIBRARY_MIGRATION, WORKBOOK_MASTER_MIGRATION, WORKBOOK_LIBRARY_CATALOG_MIGRATION, WORKBOOK_PAYLOAD_TABLE, WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION } from "../../../src/backend/storage/sqlite/workbook-migrations.js";
import { createWorkbookLibraryService, readRetainedWorkbookReference } from "../../../src/backend/workbooks/workbook-library-service.js";
import { createWorkbookLibraryAdapter } from "../../../src/backend/processing/providers/workbook-library-adapter.js";
import { createProviderClient } from "../../../src/backend/processing/providers/provider-client.js";
import { readWorkbookReferenceTask } from "../../../src/backend/processing/workbooks/tasks/read-reference.js";
import { ReadWorkbookReference, WorkbookReferenceReadRequestSchema, decodeWorkbookReference } from "../../../src/models/processing/workbooks/read-reference.js";
import { RunWorkbookReferenceSchema } from "../../../src/models/dashboard/workbooks.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../src/models/workflows/onboarding/roster.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../src/models/workflows/crm-doc-download/documents.js";
import { crmDocumentReferenceKeys, resolveCrmDocumentRows } from "../../../src/rules/crm-doc-download/reference.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { createTaskProvenanceCollector } from "../../../src/backend/runs/provenance/task-provenance.js";
import { classifyEvidenceLeaf, evidenceLeaves } from "../../../src/models/trust/evidence-classification.js";
import { compileFixtureWorkflow } from "../../support/fixtures/workflow-definition-fixtures.js";
import { createSearchWorkflowDefinitionFixtures } from "../../support/helpers/search-workflow-definition-fixtures.js";
import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { CRM_DOCUMENT_RECORDS_FIXTURE, crmDocumentReferenceFixture, crmDocumentWorkbookFixture } from "../../support/fixtures/crm-doc-download.js";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const runId = "00000000-0000-4000-8000-000000000001", signal = new AbortController().signal;

function fixture(duplicate = false) {
  const database = new DatabaseSync(":memory:"); databases.push(database);
  for (const sql of [...WORKBOOK_LIBRARY_MIGRATION.statements, ...WORKBOOK_MASTER_MIGRATION.statements, ...WORKBOOK_LIBRARY_CATALOG_MIGRATION.statements, ...WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION.statements, ...WORKBOOK_PAYLOAD_TABLE.statements]) database.exec(sql);
  database.exec("CREATE TABLE runs (id TEXT PRIMARY KEY,state TEXT NOT NULL,lifecycle_json TEXT NOT NULL); CREATE TABLE run_requests (id TEXT PRIMARY KEY,payload_json TEXT NOT NULL)");
  const transaction = <T>(work: () => T) => { database.exec("BEGIN IMMEDIATE");
    try { const result = work(); database.exec("COMMIT"); return result; } catch (cause) { database.exec("ROLLBACK"); throw cause; } };
  const repository = createWorkbookLibraryRepository({ database, read: transaction, mutate: work => transaction(() => work().result) });
  const clock = manualClock(new Date("2026-11-03T00:00:00Z"));
  const service = createWorkbookLibraryService({ repository, clock, sync: unexpectedWorkbookSync });
  const reference = crmDocumentReferenceFixture();
  const workbook = service.create(crmDocumentWorkbookFixture(duplicate, false));
  service.putType({ ...reference.snapshot.type, defaultWorkbookId: null });
  service.operatorOperation(workbook.libraryId, "type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
  service.putType({ ...reference.snapshot.type, defaultWorkbookId: workbook.libraryId });
  const request = { typeId: ONBOARDING_ROSTER_TYPE_ID, libraryId: workbook.libraryId, sheetId: "july", expectedVersion: 2,
    keys: ["two@example.test"], fields: [...CRM_DOCUMENT_ROSTER_FIELDS] };
  const snapshot = service.snapshot({ ...request, kind: "selected-source", mode: "keys", keyFieldId: "email", writableFields: [] });
  const bound = { schemaHash: deriveSchemaHash(RunWorkbookReferenceSchema, "output"), value: RunWorkbookReferenceSchema.parse({ request, snapshot }) };
  const command = { typeId: ONBOARDING_ROSTER_TYPE_ID, keys: crmDocumentReferenceKeys(CRM_DOCUMENT_RECORDS_FIXTURE) };
  return { database, repository, clock, service, workbook, bound, command };
}

it("reads EID-learned emails from the exact captured content revision", () => {
  const f = fixture();
  const output = readRetainedWorkbookReference(f.repository, f.bound, f.command), reference = decodeWorkbookReference(output.reference);
  assert.equal(reference.snapshot.version, f.bound.value.snapshot.version);
  assert.deepEqual(reference.snapshot.rows.map(row => [row.key, row.state]), [["one@example.test", "matched"], ["two@example.test", "matched"], ["other@example.test", "missing"]]);
  assert.equal(reference.snapshot.rows[0]?.matches[0]?.values.firstName, "Legal");
  assert.equal(output.sources.length, 1);
  assert.equal(output.sources[0]?.referenceDigest, output.referenceDigest);
  assert.deepEqual(resolveCrmDocumentRows(CRM_DOCUMENT_RECORDS_FIXTURE, [{ referenceDigest: output.referenceDigest, reference }]).map(person => person.resolution.state), ["resolved", "resolved"]);
  assert.deepEqual(f.bound.value.snapshot.rows.map(row => row.key), ["two@example.test"]);
});

it("preserves duplicate and missing rows and refuses stale or corrupted content", () => {
  const f = fixture(true), reference = decodeWorkbookReference(readRetainedWorkbookReference(f.repository, f.bound, f.command).reference);
  assert.equal(reference.snapshot.rows[0]?.state, "ambiguous"); assert.equal(reference.snapshot.rows[2]?.state, "missing");
  const corrupted = structuredClone(f.bound), sheet = corrupted.value.snapshot.worksheets[0]; assert.ok(sheet); sheet.name = "Changed";
  assert.throws(() => readRetainedWorkbookReference(f.repository, corrupted, f.command), error => error instanceof Error && "code" in error && error.code === "WORKBOOK_STORAGE_CORRUPT");
  const current = f.service.read(f.workbook.libraryId);
  f.service.save(f.workbook.libraryId, current.version, { ...current.workbook, name: "Edited roster" });
  assert.throws(() => readRetainedWorkbookReference(f.repository, f.bound, f.command), { code: "WORKBOOK_VERSION_CONFLICT" });
  for (const extra of [{ libraryId: "caller" }, { versionId: "original" }, { fields: ["email"] }]) assert.equal(WorkbookReferenceReadRequestSchema.safeParse({ ...f.command, ...extra }).success, false);
});

it("workbooks/read-reference — executes the real provider client/task and records every immutable reference leaf", async () => {
  const f = fixture(), { fixtureWorkflow } = createSearchWorkflowDefinitionFixtures();
  const { descriptor } = compileFixtureWorkflow(fixtureWorkflow("reference-fixture", ({ task, result }) => {
    const read = task({ id: "reference", contract: ReadWorkbookReference, replay: "checkpoint" }, [], () => f.command);
    return { steps: [[{ key: "reference", label: "Reference" }, [read]]], result: result(ReadWorkbookReference.output, [read], ({ outputs }) => outputs.reference) };
  }));
  const adapter = createWorkbookLibraryAdapter({ ...f, runId, references: { runId, read: command => readRetainedWorkbookReference(f.repository, f.bound, command),
    write: () => { throw new Error("read proof must not write workbook cells"); } } });
  const client = createProviderClient("workbooks.library", { execution: { runId, attempt: 1, nodeId: "reference", taskId: ReadWorkbookReference.id }, configSnapshot: CONFIG_SNAPSHOT,
    configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, configFingerprint: CONFIG_SNAPSHOT.fingerprint, runSignal: signal, adapters: { "workbooks.library": adapter }, clock: f.clock,
    idFactory: { next: randomUUID }, deadlineScheduler: { schedule: () => ({ cancel: () => undefined }) } });
  const collector = createTaskProvenanceCollector({ descriptor, execution: { runId, traceId: "fx-000000-0001", attempt: 1, workflowId: descriptor.id, nodeId: "reference", taskId: ReadWorkbookReference.id },
    upstreamEvidence: { checkpoints: [] }, clock: f.clock, onRecord: () => undefined });
  const output = await readWorkbookReferenceTask.impl.run({ input: f.command, ctx: { signal, providers: { "workbooks.library": client },
    log: { debug() {}, info() {}, warn() {} }, fail: (code, message): never => { throw new Error(`${code}: ${message}`); }, recordData: collector.recordData } });
  assert.equal(output.reference.snapshot.version, f.bound.value.snapshot.version);
  for (const leaf of evidenceLeaves(output)) classifyEvidenceLeaf({ kind: "task-output", taskId: ReadWorkbookReference.id }, leaf.path);
  assert.ok(collector.finalizeRead(output).provenance.every(field => field.source === "live"));
});
