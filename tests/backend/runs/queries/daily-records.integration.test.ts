import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createWorkflowRecords, WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import { DailyRecordsRunUnreadableError, DashboardSnapshotOvertakenError } from "../../../../src/backend/runs/commands/refusals.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerDailyRecordsRoute } from "../../../../src/backend/transports/http/routes/daily-records.js";
import { failureStatus } from "../../../../src/backend/transports/http/routes/failure-status.js";
import { DailyRecordsExportRequestSchema, DailyRecordsWireSchema } from "../../../../src/models/dashboard/daily-records.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { FingerprintSchema, ItemIdSchema, RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { id } from "../../../support/helpers/database-foundation/fixtures.js";
import { summaryFixture } from "../../../support/helpers/backend/served-database-surfaces-fixtures.js";

it("serves Pacific day worksheets from native retained rows and invalidates the selection after deletion", async () => {
  const f = await summaryFixture();
  try {
    const at = "2026-08-04T06:59:00.000Z";
    const runId = id(4251);
    f.db.authority.runs.enqueue(RunRecordSchema.parse({ ...f.run,
      envelope: { ...f.run.envelope, runId, itemId: runId, enqueuedAt: at, traceId: "pl-235900-4251" },
      lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: at, updatedAt: at }));
    const app: DashboardApp = new Hono();
    registerDailyRecordsRoute(app, createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: { "person-lookup": "Person Lookup" },
    }));
    app.onError((error, c) => {
      const failure = failureStatus(error);
      return c.json(failure.body, failure.status);
    });
    const url = "/api/v1/records/daily?month=2026-08&from=2026-08-03&to=2026-08-03";
    const before = f.db.getMeta();
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const wire = DailyRecordsWireSchema.parse(await response.json());
    expect(wire.rows).toContainEqual(expect.objectContaining({ runId, day: "2026-08-03", outcome: "pending", person: null,
      link: { runId, section: "logs" } }));
    expect(wire.workflows.find(workflow => workflow.workflowId === f.run.envelope.workflow)?.days).toContainEqual(expect.objectContaining({ day: "2026-08-03" }));
    expect((await app.request(`${url}&from=2026-08-04`)).status).toBe(400);
    expect((await app.request(`${url}&profile=other`)).status).toBe(400);
    expect(f.db.getMeta()).toEqual(before);
    const now = f.clock.now().toISOString();
    const terminal = f.db.authority.runs.transition({ runId, expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now }, now });
    if (terminal.state !== "applied") throw new Error("daily records fixture did not settle");
    f.db.authority.commands.insert({ commandId: id(4252), requestedAt: now, requestedBy: "local-operator", source: "queue",
      family: "run", type: "delete", target: { runId, expectedVersion: terminal.run.version } });
    f.db.authority.runs.delete({ runId, origin: "queue", commandId: id(4252), cascadeRunIds: [runId], now });
    const fresh = DailyRecordsWireSchema.parse(await (await app.request(url)).json());
    expect(fresh.rows.some(row => row.runId === runId)).toBe(false);
    expect((await app.request(`${url}&selectionDigest=${wire.selectionDigest}`)).status).toBe(503);
  } finally { await f.dispose(); }
});

it("opens a selected Pacific day despite 5,001 retained runs on another day of the month", async () => {
  const f = await summaryFixture();
  try {
    const busyDay = "2026-08-02";
    const selectedDay = "2026-08-03";
    const original = f.db.dashboard.readActivityRuns;
    const runs = vi.spyOn(f.db.dashboard, "readActivityRuns");
    const workflow = f.run.envelope.workflow;
    runs.mockImplementation((from, to, page) => {
      if (from <= busyDay && busyDay <= to && page?.workflow === workflow) {
        const start = page.after === undefined ? 0 : Number(page.after[1].slice(-12));
        return Array.from({ length: Math.min(page.limit, 5_001 - start) }, (_, index) => ({
          run: RunRecordSchema.parse({ ...f.run, envelope: { ...f.run.envelope,
            runId: id(start + index + 1), enqueuedAt: busyDay + "T19:00:00.000Z" } }),
          localDay: busyDay, topLevel: true, delegationWait: null,
        }));
      }
      return original(from, to, page);
    });
    const reader = createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    });
    expect(() => reader.read({ month: "2026-08", from: selectedDay, to: selectedDay, workflow })).not.toThrow();
    expect(runs.mock.calls.every(([from, to]) => from === selectedDay && to === selectedDay)).toBe(true);
  } finally { await f.dispose(); }
});

it("counts all 5,000 same-day sources before filtering to two workflows and refuses one more", async () => {
  const f = await summaryFixture();
  try {
    const day = "2026-07-31";
    const { dashboard } = f.db;
    const { workflow, runId } = f.run.envelope;
    const other = WorkflowIdSchema.parse("unselected-workflow");
    const query = { month: "2026-07", from: day, to: day, workflowIds: [workflow, WorkflowIdSchema.parse("separations")] };
    const original = dashboard.readActivityRuns;
    let otherCount = 4_999;
    vi.spyOn(dashboard, "activityRunWorkflows").mockReturnValue([workflow, other]);
    vi.spyOn(dashboard, "readActivityRuns").mockImplementation((from, to, page) => {
      if (page?.workflow !== other) return original(from, to, page);
      const start = page.after === undefined ? 0 : Number(page.after[1].slice(-12));
      return Array.from({ length: Math.min(page.limit, otherCount - start) }, (_, index) => {
        const key = id(start + index + 1);
        const envelope = { ...f.run.envelope, workflow: other, runId: RunIdSchema.parse(key), itemId: ItemIdSchema.parse(key) };
        return { run: { ...f.run, envelope }, localDay: day, topLevel: true, delegationWait: null };
      });
    });
    const empty = dashboard.readActivityEvidence({ terminal: [], people: [], failures: [], untitled: [] });
    const evidence = vi.spyOn(dashboard, "readActivityEvidence").mockReturnValue(empty);
    const reader = createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    });
    expect(reader.read(query)).toMatchObject({ totals: { records: 1 }, rows: [{ runId, workflowId: workflow, day }] });
    expect(evidence).toHaveBeenCalledTimes(5_000);
    evidence.mockClear();
    otherCount += 1;
    expect(() => reader.read(query)).toThrow("Select a shorter daily records range.");
    expect(evidence.mock.calls.length).toBeLessThan(5_001);
  } finally { await f.dispose(); }
});

async function expectNamedUnreadable(read: () => unknown, run: { envelope: { runId: string; workflow: string } }) {
  try {
    await read();
    throw new Error("daily records read succeeded");
  } catch (error) {
    expect(error).toBeInstanceOf(DailyRecordsRunUnreadableError);
    if (!(error instanceof DailyRecordsRunUnreadableError)) throw error;
    expect(error.message).toContain(run.envelope.runId);
    expect(error.message).toContain(run.envelope.workflow);
    expect(error.message).toContain("Logs");
    expect(error.message).not.toContain("daily-records-day-mismatch");
    expect(error.cause).toEqual(expect.objectContaining({ message: "daily-records-day-mismatch" }));
  }
}

it("names the run and workflow when a day, range, month or export read cannot project it", async () => {
  const f = await summaryFixture();
  try {
    const selectedDay = "2026-08-03";
    const run = RunRecordSchema.parse({ ...f.run, envelope: { ...f.run.envelope,
      runId: id(4260), itemId: id(4260), enqueuedAt: "2026-08-02T19:00:00.000Z" } });
    vi.spyOn(f.db.dashboard, "readActivityRuns").mockReturnValue([{ run, localDay: selectedDay, topLevel: true, delegationWait: null }]);
    const reader = createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    });
    const query = { month: "2026-08", from: selectedDay, to: selectedDay };
    for (const selection of [query, { ...query, from: "2026-08-01" }, { ...query, from: "2026-08-01", to: "2026-08-31" }]) {
      await expectNamedUnreadable(() => reader.read(selection), run);
    }
    await expectNamedUnreadable(() => reader.readExport?.({
      selection: { ...query, workflow: run.envelope.workflow, selectionDigest: FingerprintSchema.parse("a".repeat(64)) }, scope: "day", format: "csv",
    }), run);
  } finally { await f.dispose(); }
});

it("serves a made-up workflow's declared person, job and document and lists an undeclared workflow without a person", async () => {
  const f = await summaryFixture();
  try {
    const at = "2026-08-03T19:00:00.000Z";
    const declared = WorkflowIdSchema.parse("made-up-filing");
    const undeclared = WorkflowIdSchema.parse("made-up-silent");
    const input = { worker: "10000001", workerName: "Example, Fern", position: "40000001", page: 4 };
    const storedInput = z.strictObject({ worker: z.string(), workerName: z.string(), position: z.string(), page: z.number() });
    for (const [index, workflow] of [declared, undeclared].entries()) {
      const runId = id(4270 + index);
      f.db.authority.runs.enqueue(RunRecordSchema.parse({ ...f.run,
        envelope: { ...f.run.envelope, workflow, runId, itemId: runId, enqueuedAt: at, traceId: `pl-120000-${4270 + index}` },
        input: { ...f.run.input, raw: input, parsed: { ...f.run.input.parsed, value: input } },
        lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: at, updatedAt: at }));
    }
    const records = createWorkflowRecords([{ definition: { id: undeclared } }, { definition: { id: declared }, records: {
      subject: run => {
        const { worker, workerName, position, page } = storedInput.parse(run.input.parsed.value);
        return { eid: worker, name: workerName, job: { kind: "position-number", number: position }, document: `Emergency Contact · page ${page}` };
      },
    } }]);
    const deps = { database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {} };
    const query = { month: "2026-08", from: "2026-08-03", to: "2026-08-03" };
    const wire = createDailyRecordsReader({ ...deps, records }).read(query);
    const { rows, selectionDigest } = DailyRecordsWireSchema.parse(wire);
    expect(rows.filter(row => row.workflowId === declared)).toMatchObject([{ runId: id(4270), day: "2026-08-03", outcome: "pending",
      person: { label: "Example, Fern" }, job: { kind: "position-number", number: "40000001" }, document: "Emergency Contact · page 4" }]);
    expect(rows.filter(row => row.workflowId === undeclared)).toMatchObject([{ runId: id(4271), day: "2026-08-03", outcome: "pending",
      person: null, job: null, document: null }]);
    expect(() => createDailyRecordsReader(deps).read({ ...query, selectionDigest }))
      .toThrow(DashboardSnapshotOvertakenError);
  } finally { await f.dispose(); }
});

it("lists declared workbooks with the same labels in a month without runs", async () => {
  const f = await summaryFixture();
  try {
    const reader = createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    });
    const populated = DailyRecordsWireSchema.parse(reader.read({ month: "2026-07", from: "2026-07-31", to: "2026-07-31" }));
    expect(populated.totals.records).toBe(1);
    const empty = DailyRecordsWireSchema.parse(reader.read({ month: "2026-06", from: "2026-06-01", to: "2026-06-01" }));
    expect(empty.workflows).toEqual(populated.workflows.map(workflow => ({ ...workflow, days: [] })));
    expect(empty.workflows).toContainEqual({ workflowId: "person-lookup", label: "Person Lookup", days: [] });
    expect(empty.workflows).toContainEqual({ workflowId: "separations", label: "Separations", days: [] });
    expect(empty.totals.records).toBe(0);
  } finally { await f.dispose(); }
});

it("checks the digest before exporting a populated workbook from an empty day", async () => {
  const f = await summaryFixture();
  try {
    const reader = createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    });
    const query = { month: "2026-07", from: "2026-07-01", to: "2026-07-01", workflow: f.run.envelope.workflow };
    const selection = DailyRecordsWireSchema.parse(reader.read(query));
    expect(selection.totals.records).toBe(0);
    const request = DailyRecordsExportRequestSchema.parse({
      selection: { ...query, selectionDigest: selection.selectionDigest }, scope: "workbook", format: "csv",
    });
    expect(reader.readExport?.(request)).toEqual(expect.arrayContaining([expect.objectContaining({ day: "2026-07-31", workflowLabel: "Person Lookup" })]));
    for (const scope of ["day", "range"] as const) {
      expect(() => reader.readExport?.({ ...request, scope })).toThrow("No retained daily records match this selection");
    }
    expect(() => reader.readExport?.({ ...request, selection: { ...request.selection, selectionDigest: FingerprintSchema.parse("a".repeat(64)) } }))
      .toThrow(DashboardSnapshotOvertakenError);
    const emptyQuery = { ...query, workflow: WorkflowIdSchema.parse("separations") };
    const empty = DailyRecordsWireSchema.parse(reader.read(emptyQuery));
    expect(() => reader.readExport?.({ ...request, selection: { ...emptyQuery, selectionDigest: empty.selectionDigest } }))
      .toThrow("No retained daily records match this selection");
  } finally { await f.dispose(); }
});
