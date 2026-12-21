import assert from "node:assert/strict";
import { queueRowActions } from "../../../../src/backend/runs/projections/queue-row-actions.js";
import { failureDecision } from "../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { FailureDetailWireSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { WorkbookLibraryEntrySchema, projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { SavedWorkbookSchema } from "../../../../src/models/dashboard/workbooks.js";
import { OCR_INPUT_EXAMPLE } from "../../../../src/models/workflows/ocr/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../../src/models/workflows/ocr/roster.js";
import { StandaloneOcrInput } from "../../../../src/models/workflows/standalone-ocr/input.js";
import { standaloneOcrWorkflow } from "../../../../src/workflows/standalone-ocr/workflow.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { registeredModule } from "../../helpers/registered-workflows.js";
import { FIXTURE_IDS } from "./fixture-queue.js";
import { detail } from "./run-wiring-logs-fixtures.js";
import { FIXTURE_START_PICKER_BOOTSTRAP, FIXTURE_START_PICKER_DAY_WIRE } from "../../helpers/dashboard/mock-world/fixture-start.js";

export const { descriptor } = registeredModule(standaloneOcrWorkflow);
const sheets = [{ id: "archive", name: "Archive" }, { id: "people", name: "People" }];
const roster = WorkbookLibraryEntrySchema.parse({ libraryId: "roster", version: 2, name: "Roster.xlsx", updatedAt: "2026-11-01T00:00:00Z", rowCount: 2,
  worksheets: sheets, metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null },
  type: { id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: [...OCR_ROSTER_FIELDS], defaultWorkbookId: "roster" },
  state: { libraryId: "roster", revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });
const savedRoster = SavedWorkbookSchema.parse({ libraryId: "roster", version: roster.version, createdAt: roster.updatedAt, savedAt: roster.updatedAt, workbook: {
  name: roster.name, libraryId: "roster", themes: [], hasFormulas: false, sheets: sheets.map(sheet => ({ ...sheet, width: OCR_ROSTER_FIELDS.length, hidden: [],
    columnBindings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ id: `binding-${column}`, sourceColumn: column, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: OCR_ROSTER_FIELDS.map(value => ({ value })) }, { id: "person", cells: [{ value: "10800000" }, { value: "Example Person" }] }] })) } });
export const ROSTER_READS: Partial<DashboardClient> = {
  workbookCatalog: async () => [roster], workbookTypes: async () => [roster.type], workbookOpen: async () => savedRoster,
  workbookCompatibility: async () => projectWorkbookCompatibility([descriptor], [{ libraryId: roster.libraryId, version: roster.version, origin: { kind: "local" }, removed: false,
    sheets: sheets.map(sheet => ({ ...sheet, mappings: OCR_ROSTER_FIELDS.map((fieldId, column) => ({ fieldId, column, basis: "manual" as const })) })) }]),
};

export const SOURCE_PDF = StandaloneOcrInput.parse({
  document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId,
  fileName: "synthetic.pdf", formType: "oath", rosterMode: "none", reading: { kind: "subscription" },
});

export const ORIGINAL_ROSTER_REFERENCES = ["people", "archive"].map(sheetId => ({
  typeId: OCR_ROSTER_TYPE_ID, libraryId: roster.libraryId, sheetId, version: roster.version,
}));

export const PLANNED_ROSTER_REFERENCES = ORIGINAL_ROSTER_REFERENCES.map(({ sheetId }) => {
  const worksheet = roster.worksheets.find(sheet => sheet.id === sheetId);
  assert.ok(worksheet);
  return { libraryId: roster.libraryId, version: roster.version, worksheets: [{ sheetId, name: worksheet.name }], type: roster.type };
});

type OcrOutcome = "done" | "failed" | "cancelled";
type RosterEvidence = "exact" | "stale" | "missing-workbook" | "missing-pdf" | "missing-mode";

function ocrRow(status: OcrOutcome, cancelledRetry = false) {
  const done = FIXTURE_START_PICKER_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.doneRun);
  assert.ok(done?.surfaceKind === "single" && done.parent === null && done.status === "done");
  const actions = queueRowActions(descriptor.actions, { status, rowRevision: done.rowRevision, dryRun: done.dryRun,
    cancelled: status === "cancelled", cancelledReadingRetryAvailable: cancelledRetry,
    isChild: false, parkedWrite: false, memberCount: 0, isMember: false, named: false, hasReviewPanel: descriptor.capabilities?.review ?? false });
  assert.ok(actions.some(action => action.kind === "navigation" && action.navigate.kind === "rerun"
    && action.navigate.expectedVersion === done.rowRevision));
  return QueueSurfaceWireSchema.parse({ ...done, workflowId: descriptor.id, descriptorVersion: descriptor.version,
    descriptorHash: descriptor.contractFingerprint, status, ...(status === "cancelled" ? { cancelledBy: "operator" } : {}), title: SOURCE_PDF.fileName, actions });
}

export function completedOcrFixture(mode: "saved" | "none", evidence?: RosterEvidence) {
  return ocrFixture(mode, "done", evidence);
}

export function failedOcrFixture(evidence?: "missing-workbook") {
  return ocrFixture("saved", "failed", evidence);
}

type RetryEvidence = "current" | "stale" | "absent" | "wrong retryOf" | "same attempt" | "parented" | "lost";

function retryFailure(row: ReturnType<typeof ocrRow>, evidence: RetryEvidence) {
  const nodeId = "first", summary = "The PDF could not be read";
  const { runId, traceId, attempt, workflowId } = row;
  const failure = FailureDetailWireSchema.parse({
    runId, traceId, attempt, workflowId, nodeId, summary, failureId: FIXTURE_IDS.failureId,
    native: { eventId: FIXTURE_IDS.failureId, order: 1, runId, traceId, attempt, nodeId },
    display: { title: "PDF read failed", observation: summary },
    fingerprint: "e".repeat(64), code: "DOCUMENT_READ_TIMEOUT", transient: true, writeState: "not-attempted",
    subject: { state: "absent", reason: "No subject" },
    causeChain: [{ code: "DOCUMENT_READ_TIMEOUT", summary, role: "primary", transient: true }],
    remediation: [{ kind: "operator-action", message: "Review the failed read." }], sameFingerprintSeen: 1,
    diagnosticBundle: { state: "absent", reason: "No capture" }, occurredAt: row.updatedAt,
    ...(evidence === "absent" ? {} : { retry: { key: "retry-failed-step", label: "Retry step", kind: "command", command: "retry",
      expectedVersion: evidence === "stale" ? row.rowRevision + 1 : row.rowRevision, intent: "neutral", icon: "retry", placement: ["banner"] } }),
  });
  return { ...failure, decision: failureDecision(failure) };
}

export function selectiveOcrRetryFixture(evidence: RetryEvidence, outcome: "failed" | "cancelled" = "failed") {
  const fixture = ocrFixture("saved", outcome, undefined, outcome === "cancelled" && evidence !== "absent"), { row } = fixture;
  const source = RunDetailWireSchema.parse({ ...detail({ row, workflowLabel: descriptor.label }),
    availableSections: outcome === "failed" ? ["logs", "failure"] : ["logs"],
    ...(outcome === "cancelled" ? { outcome: { state: "terminal", result: "cancelled", completedAt: row.updatedAt },
      cancellation: { title: "Run cancelled", at: row.updatedAt, requestedBy: "operator", outcome: "You cancelled this run." } } : {}) });
  const runId = "5a000000-0000-4000-8000-000000000002";
  const next = RunDetailWireSchema.parse({ ...source, runId, rowRevision: 1, availableSections: ["logs"],
    cancellation: undefined, outcome: { state: "absent", reason: "Not complete" },
    header: { ...source.header, runId, status: "queued", retryOf: evidence === "wrong retryOf" ? FIXTURE_IDS.failedRun : row.runId,
      attempt: evidence === "same attempt" ? row.attempt : row.attempt + 1,
      ...(evidence === "parented" ? { parentRunId: row.runId } : {}) } });
  const runDetail: DashboardClient["runDetail"] = async requested => {
    if (requested === runId) return next;
    assert.equal(requested, row.runId);
    return source;
  };
  const runSection: DashboardClient["runSection"] = async (requested, section) => {
    assert.equal(requested, row.runId);
    if (section === "logs") return RunDetailSectionResponseSchema.parse({ section, payload: {
      runId: requested, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" },
    } });
    assert.equal(section, "failure");
    return RunDetailSectionResponseSchema.parse({ section, payload: { state: "available", value: retryFailure(row, evidence) } });
  };
  const executeCommand: DashboardClient["executeCommand"] = async input => {
    const { commandId } = CommandRequestSchema.parse(input);
    if (evidence === "lost") throw new Error("Synthetic Retry reply lost");
    return CommandResultSchema.parse({ state: "applied", commandId,
      affectedTargets: [{ family: "run", runId }, { family: "run", runId: row.runId }] });
  };
  return { ...fixture, replacementId: runId, retryReads: { runDetail, runSection, executeCommand } };
}

function ocrFixture(mode: "saved" | "none", outcome: OcrOutcome, evidence: RosterEvidence | undefined, cancelledRetry = false) {
  const bootstrap = FIXTURE_START_PICKER_BOOTSTRAP;
  const base = FIXTURE_START_PICKER_DAY_WIRE;
  const row = ocrRow(outcome, cancelledRetry);
  const statusCounts = [{ status: outcome, count: 1 }];
  const day = DashboardDayWireSchema.parse({ ...base, queueSurfaces: [row], statusCounts,
    workflowCounts: [{ workflowId: descriptor.id, count: 1, statusCounts }],
    workerCards: [], workerPools: [], workerAuthority: { state: "present", members: [] } });
  const source = { runId: row.runId, expectedVersion: row.rowRevision };
  const sourceInput = { ...SOURCE_PDF, rosterMode: mode };
  const snapshot = RerunValuesSnapshotSchema.parse({
    sourceInput: { state: "available", value: Object.fromEntries(Object.entries(sourceInput).filter(([field]) =>
      !(evidence === "missing-pdf" && field === "document" || evidence === "missing-mode" && field === "rosterMode"))) },
    source: { runId: row.runId, version: row.rowRevision, workflow: row.workflowId, descriptorVersion: row.descriptorVersion,
      contractFingerprint: row.descriptorHash, outcome, dryRun: row.dryRun, priority: row.priority, browserMode: "headless" },
    ...(mode !== "saved" || evidence === "missing-workbook" ? {} : { spreadsheets: rosterEvidence(evidence) }),
    steps: descriptor.timeline.map((step, index) => {
      const failed = index === 0 && outcome === "failed";
      return { key: step.key, state: failed ? "failed" : "completed",
        nodes: step.nodes.map(({ id: nodeId }) => ({ nodeId, state: failed ? "failed" : "completed", reason: failed ? "failure" : "checkpoint" })) };
    }),
    values: [], transactions: [],
  });
  return { profile: { bootstrap, day, descriptorHash: bootstrap.descriptorHash }, source, snapshot, row };
}

function rosterEvidence(evidence: "exact" | "stale" | "missing-pdf" | "missing-mode" | undefined) {
  if (evidence === "exact") return ORIGINAL_ROSTER_REFERENCES;
  if (evidence === "stale") return ORIGINAL_ROSTER_REFERENCES.map(pick => ({ ...pick, version: pick.version - 1 }));
  return ORIGINAL_ROSTER_REFERENCES.map(({ typeId, libraryId, sheetId }) => ({ typeId, libraryId, sheetId }));
}
