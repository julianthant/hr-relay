import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { composeCommandRequest } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { RunDetailSectionResponseSchema } from "../../../../src/models/dashboard/run-detail.js";
import { SavedWorkbookWireSchema, WorkbookImportResultSchema } from "../../../../src/models/dashboard/editable-workbook.js";
import { StartPlanWireSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

type StartOptions = Partial<Pick<StartPlanRequest, "priority" | "dryRun" | "selectedStepKeys" | "stepOmissions" | "workbookReferences">>;
type Submission = Readonly<Record<string, unknown>>;
type Spreadsheet = Readonly<{ name: string; sheet: string; fields: readonly string[]; rows: readonly (readonly (string | null)[])[] }>;

const SHEET_ID = "sheet";

async function openSession(origin: string) {
  const opened = await fetch(`${origin}/api/v1/profile/state`);
  const session = opened.headers.get("x-relay-session");
  assert.ok(session, await opened.text());
  return async (route: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(`${origin}/api/v1/${route}`, { method: body === undefined ? "GET" : "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": session }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const answer = await response.text();
    assert.ok(response.ok, `${route} refused: ${answer}`);
    return JSON.parse(answer);
  };
}

async function startRuns(origin: string, workflowId: string, submissions: readonly Submission[], options: StartOptions): Promise<string[]> {
  const request = await openSession(origin);
  const plan = StartPlanWireSchema.parse(await request("start-plans", { workflowId, submissions, dryRun: false, ...options }));
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await request("commands", { commandId: randomUUID(), family: "start", type: "start-run",
    requestedAt: systemClock.now().toISOString(), requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }));
  assert.ok(started.state === "applied", JSON.stringify(started));
  const runIds = started.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
  assert.equal(runIds.length, submissions.length, JSON.stringify(started));
  return runIds;
}

async function importSpreadsheet(origin: string, { name, sheet, fields, rows }: Spreadsheet) {
  const request = await openSession(origin);
  const columnBindings = fields.map((fieldId, index) => ({ id: `column-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" }));
  const cells = [fields, ...rows].map((row, index) => ({ id: `row-${String(index + 1)}`, cells: row.map(value => ({ value })) }));
  const { workbook } = WorkbookImportResultSchema.parse(await request("workbooks/import", { workbook: { name, themes: [], hasFormulas: false,
    sheets: [{ id: SHEET_ID, name: sheet, width: fields.length, hidden: [], headerRow: 1, columnBindings, rows: cells }] } }));
  return { entry: 1, libraryId: workbook.libraryId, sheetId: SHEET_ID, expectedVersion: workbook.version };
}

async function spreadsheetRows(origin: string, libraryId: string) {
  const request = await openSession(origin);
  const { workbook } = SavedWorkbookWireSchema.parse(await request(`workbooks/${libraryId}`));
  return workbook.sheets.flatMap(sheet => sheet.rows.slice(1).map(row => row.cells.map(cell => cell.value)));
}

export function journeyRequests(origin: string) {
  return {
    async answerNotSaved(runId: string) {
      const request = await openSession(origin);
      const section = RunDetailSectionResponseSchema.parse(await request(`runs/${runId}/parked-write`));
      assert.ok(section.section === "parked-write");
      const action = section.payload.actions.find(candidate => candidate.key === "recheck-write");
      assert.ok(action?.kind === "command" && action.writeTarget);
      const { occurrenceKeyDigest, ...target } = action.writeTarget;
      const result = CommandResultSchema.parse(await request("commands", { commandId: randomUUID(), family: "run", type: "resolve-write-absent",
        requestedAt: systemClock.now().toISOString(), requestedBy: "local-operator", source: "run-detail",
        target: { ...target, runId, expectedVersion: action.expectedVersion }, payload: { occurrenceKeyDigest } }));
      assert.equal(result.state, "applied", JSON.stringify(result));
    },
    async markFailed(runId: string) {
      const request = await openSession(origin);
      const section = RunDetailSectionResponseSchema.parse(await request(`runs/${runId}/parked-write`));
      assert.ok(section.section === "parked-write");
      const parkedWrite = section.payload;
      const action = parkedWrite.actions.find(candidate => candidate.key === "fail-read-back");
      assert.ok(action?.kind === "command");
      const command = composeCommandRequest(action, { runId, expectedVersion: action.expectedVersion }, { actorId: "local-operator", source: "run-detail", parkedWrite });
      assert.ok(command.state === "ready");
      const result = CommandResultSchema.parse(await request("commands", command.request));
      assert.equal(result.state, "applied", JSON.stringify(result));
    },
    async groupBatch(target: { batchId: string; expectedVersion: number }) {
      const request = await openSession(origin);
      const result = CommandResultSchema.parse(await request("commands", { commandId: randomUUID(), family: "workflow-batch", type: "set-batch-grouping",
        requestedAt: systemClock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", target, payload: { groupInQueue: true } }));
      assert.equal(result.state, "applied", JSON.stringify(result));
    },
    start: async (workflowId: string, submission: Submission, options: StartOptions = {}) => (await startRuns(origin, workflowId, [submission], options))[0],
    startBatch: (workflowId: string, submissions: readonly Submission[]) => startRuns(origin, workflowId, submissions, {}),
    importSpreadsheet: (spreadsheet: Spreadsheet) => importSpreadsheet(origin, spreadsheet),
    spreadsheetRows: (libraryId: string) => spreadsheetRows(origin, libraryId),
  };
}
