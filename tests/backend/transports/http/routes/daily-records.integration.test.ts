import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import readXlsxFile from "read-excel-file/node";
import { expect, it } from "vitest";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { composeShellLaneReads } from "../../../../../src/backend/app/composition/dashboard/shell.js";
import { WORKFLOW_RECORDS } from "../../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../../src/backend/runs/queries/daily-records.js";
import { registerDailyRecordsRoute } from "../../../../../src/backend/transports/http/routes/daily-records.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { DailyRecordsWireSchema } from "../../../../../src/models/dashboard/daily-records.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { id, foundationFixture } from "../../../../support/helpers/database-foundation/fixtures.js";
import { insertMeasuredSearchRun } from "../../../../support/helpers/backend/cross-date-search-harness.js";
import { OPERATOR_JSON_HEADERS } from "../../../../support/helpers/backend/http-route-harness.js";

type Fixture = Awaited<ReturnType<typeof foundationFixture>>;

function enqueue({ db, run }: Fixture, seed: number, at: string) {
  const runId = id(seed);
  db.authority.runs.enqueue(RunRecordSchema.parse({ ...run,
    envelope: { ...run.envelope, runId, itemId: runId, enqueuedAt: at, traceId: `pl-235900-${seed}` },
    lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: at, updatedAt: at }));
  return runId;
}

const query = { month: "2026-08", from: "2026-08-03", to: "2026-08-03", workflow: "person-lookup", outcome: "pending" };

async function getRecords(app: DashboardApp, selection: Record<string, string> = query) {
  const response = await app.request(`/api/v1/records/daily?${new URLSearchParams(selection)}`);
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return DailyRecordsWireSchema.parse(body);
}

function postExport(app: DashboardApp, payload: unknown) {
  return app.request("/api/v1/records/daily/export", {
    method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify(payload),
  });
}

it("exports all matching retained days through the profile read host with no visible page slice", async () => {
  const f = await foundationFixture();
  try {
    for (let seed = 5001; seed <= 5101; seed++) enqueue(f, seed, "2026-08-04T06:59:00.000Z");
    enqueue(f, 5200, "2026-07-31T18:00:00.000Z");
    enqueue(f, 5201, "2026-08-04T07:00:00.000Z");
    const cancelled = enqueue(f, 5202, "2026-07-30T18:00:00.000Z");
    const now = f.clock.now().toISOString();
    const commandId = id(5203);
    expect(testRunService(f.db, f.clock).transition({ commandId, runId: cancelled, expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } }).state).toBe("applied");
    expect(f.db.authority.runResults.get(cancelled)?.result.value).toMatchObject({
      kind: "lifecycle-evidence", outcome: "cancelled", commandId,
    });
    const other = insertMeasuredSearchRun(f.db, { authorityPath: f.path, seed: 4300, enqueuedAt: "2026-08-03T20:00:00.000Z" });

    const lanes = createComposedDashboardReadHost({ admission: f.profile.admission, database: f.db, clock: f.clock, lanes: ["navigation", "search"] });
    try {
      const app: DashboardApp = new Hono();
      registerDailyRecordsRoute(app, composeShellLaneReads(lanes, new Uint8Array(32).fill(5)).dailyRecords);
      app.onError((error, c) => {
        const failure = failureStatus(error);
        return c.json(failure.body, failure.status);
      });
      const before = f.db.getMeta();
      const visible = await getRecords(app);
      const future = await app.request("/api/v1/records/daily/search", {
        method: "POST", headers: OPERATOR_JSON_HEADERS,
        body: JSON.stringify({ month: "2099-01", from: "2099-01-01", to: "2099-01-01", search: "synthetic" }),
      });
      expect(future.status).toBe(409);
      expect(await future.json()).toEqual({
        state: "error", code: "SECTION_UNAVAILABLE", retryable: false, message: `Daily records are available through ${visible.today}`,
      });
      expect(visible.rows).toHaveLength(100);
      expect(visible.totals.records).toBe(101);
      expect(visible.workflows).toContainEqual(expect.objectContaining({
        workflowId: "separations", days: [{ day: "2026-08-03", records: 1 }],
      }));
      expect(visible.nextOffset).toBe(100);
      const selection = { ...query, selectionDigest: visible.selectionDigest };
      const secondPage = await getRecords(app, { ...selection, offset: String(visible.nextOffset) });
      expect(secondPage.totals).toEqual(visible.totals);
      expect(secondPage.selectionDigest).toBe(visible.selectionDigest);
      expect(secondPage.rows).toHaveLength(1);
      expect(new Set([...visible.rows, ...secondPage.rows].map(row => row.id)).size).toBe(101);
      const day = await postExport(app, { selection, scope: "day", format: "csv" });
      expect(day.status).toBe(200);
      const csv = await day.text();
      expect(csv.trimEnd().split("\r\n")).toHaveLength(102);
      expect(csv).not.toContain(other.envelope.runId);
      expect(csv).not.toContain(id(5001));
      expect(csv).not.toContain("separations");

      const rangeQuery = { ...query, to: "2026-08-04" };
      const range = await getRecords(app, rangeQuery);
      const rangeExport = await postExport(app, {
        selection: { ...rangeQuery, selectionDigest: range.selectionDigest }, scope: "range", format: "csv",
      });
      expect(rangeExport.status).toBe(200);
      expect((await rangeExport.text()).trimEnd().split("\r\n")).toHaveLength(103);

      const workbook = await postExport(app, { selection, scope: "workbook", format: "xlsx" });
      expect(workbook.status).toBe(200);
      const sheets = await readXlsxFile(Buffer.from(await workbook.arrayBuffer()));
      expect(sheets.map(({ sheet }) => sheet)).toEqual(["2026-08-04", "2026-08-03", "2026-07-31"]);
      expect(sheets.map(({ data }) => data.length)).toEqual([2, 102, 3]);
      expect(sheets[1]?.data[1]?.slice(0, 4)).toEqual(["2026-08-03", "Person Lookup", "Pending", 1]);
      expect(sheets[2]?.data.slice(1).map(row => row.slice(0, 3))).toEqual([
        ["2026-07-31", "Person Lookup", "Pending"], ["2026-07-31", "Person Lookup", "Pending"],
      ]);

      const emptyQuery = { ...query, from: "2025-08-03", to: "2025-08-03", month: "2025-08" };
      const empty = await getRecords(app, emptyQuery);
      expect((await postExport(app, { selection: { ...emptyQuery, selectionDigest: empty.selectionDigest },
        scope: "day", format: "csv" })).status).toBe(409);
      const fromEmpty = await postExport(app, { selection: { ...emptyQuery, selectionDigest: empty.selectionDigest }, scope: "workbook", format: "csv" });
      expect(fromEmpty.status).toBe(200);
      expect((await fromEmpty.text()).trimEnd().split("\r\n")).toHaveLength(105);
      expect((await postExport(app, { selection: { ...selection, outcome: "cancelled" },
        scope: "workbook", format: "xlsx" })).status).toBe(503);

      expect(f.db.getMeta()).toEqual(before);
      enqueue(f, 5400, "2026-08-03T22:00:00.000Z");
      for (const scope of ["day", "range", "workbook"]) {
        const stale = await postExport(app, { selection, scope, format: "csv" });
        expect(stale.status).toBe(503);
        expect(await stale.json()).toMatchObject({ code: "DASHBOARD_SNAPSHOT_OVERTAKEN" });
        expect(stale.headers.has("content-disposition")).toBe(false);
      }
    } finally { await lanes.close(); }
  } finally { await f.dispose(); }
});

it.each([
  { day: "2026-03-08", before: "2026-03-08T07:59:59Z", start: "2026-03-08T08:00:00Z", last: "2026-03-09T06:59:59Z", after: "2026-03-09T07:00:00Z" },
  { day: "2025-11-02", before: "2025-11-02T06:59:59Z", start: "2025-11-02T07:00:00Z", last: "2025-11-03T07:59:59Z", after: "2025-11-03T08:00:00Z" },
])("reads the Pacific day $day across its daylight-saving boundary", async ({ day, before, start, last, after }) => {
  const f = await foundationFixture();
  try {
    enqueue(f, 5501, before);
    const startId = enqueue(f, 5502, start);
    const lastId = enqueue(f, 5503, last);
    enqueue(f, 5504, after);
    const app: DashboardApp = new Hono();
    registerDailyRecordsRoute(app, createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    }));
    const visible = await getRecords(app, { ...query, month: day.slice(0, 7), from: day, to: day });
    expect(visible.rows.map(({ runId, day }) => [runId, day])).toEqual([[lastId, day], [startId, day]]);
  } finally { await f.dispose(); }
});

it.each(["schema", "parent-trace"] as const)("names a run with stored %s damage through the real read lane", async damage => {
  const f = await foundationFixture();
  try {
    const at = "2026-08-03T19:00:00.000Z";
    const parentId = enqueue(f, 5600, at);
    const runId = enqueue(f, 5601, at);
    const child = f.db.authority.runs.get(runId);
    if (child === undefined) throw new Error("missing fixture run");
    const lanes = createComposedDashboardReadHost({ admission: f.profile.admission, database: f.db, clock: f.clock, lanes: ["navigation", "search"] });
    try {
      const app: DashboardApp = new Hono();
      registerDailyRecordsRoute(app, composeShellLaneReads(lanes, new Uint8Array(32).fill(5)).dailyRecords);
      app.onError((error, c) => {
        const failure = failureStatus(error);
        return c.json(failure.body, failure.status);
      });
      const visible = await getRecords(app);
      using raw = new DatabaseSync(f.path);
      const envelope = damage === "schema" ? { ...child.envelope, invalidFixtureField: true }
        : { ...child.envelope, parent: { runId: parentId, tracePrefix: "pl-235900-9999", edgeId: "members" } };
      const original = raw.prepare("SELECT envelope_json, parent_id FROM runs WHERE id=?").get(runId);
      if (original === undefined) throw new Error("missing stored fixture run");
      const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name='runs_identity'").get()?.sql;
      if (typeof trigger !== "string") throw new Error("missing runs identity guard");
      raw.exec("DROP TRIGGER runs_identity");
      try {
        expect(raw.prepare("UPDATE runs SET envelope_json=?,parent_id=? WHERE id=?")
          .run(JSON.stringify(envelope), damage === "parent-trace" ? parentId : null, runId).changes).toBe(1);
        raw.exec(trigger);
        const url = `/api/v1/records/daily?${new URLSearchParams(query)}`;
        const response = await app.request(url);
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ code: "DAILY_RECORDS_RUN_UNREADABLE",
          message: `Daily records could not read run ${runId} (person-lookup). Open that run's Logs.` });
        const download = await postExport(app, { selection: { ...query, selectionDigest: visible.selectionDigest }, scope: "day", format: "csv" });
        expect(download.status).toBe(500);
        expect(await download.json()).toMatchObject({ code: "DAILY_RECORDS_RUN_UNREADABLE",
          message: `Daily records could not read run ${runId} (person-lookup). Open that run's Logs.` });
      } finally {
        raw.exec("DROP TRIGGER IF EXISTS runs_identity");
        raw.prepare("UPDATE runs SET envelope_json=?,parent_id=? WHERE id=?").run(original.envelope_json, original.parent_id, runId);
        raw.exec(trigger);
      }
    } finally { await lanes.close(); }
  } finally { await f.dispose(); }
});

it.each(["direct", "lane"] as const)("pages and exports grouped results in one workflow through the %s Records reader", async mode => {
  const f = await foundationFixture();
  const lanes = mode === "lane" ? createComposedDashboardReadHost({
    admission: f.profile.admission, database: f.db, clock: f.clock, lanes: ["navigation", "search"],
  }) : undefined;
  try {
    const runIds = Array.from({ length: 105 }, (_, index) => enqueue(f, 6000 + index,
      new Date(Date.parse("2026-08-03T18:00:00Z") + index * 1000).toISOString()));
    const cancelled = runIds.at(-1);
    if (cancelled === undefined) throw new Error("missing cancellation fixture");
    expect(testRunService(f.db, f.clock).transition({ commandId: id(6200), runId: cancelled, expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }).state).toBe("applied");
    enqueue(f, 6201, "2026-08-02T18:00:00Z");
    insertMeasuredSearchRun(f.db, { authorityPath: f.path, seed: 4202, enqueuedAt: "2026-08-03T18:00:00Z" });
    const app: DashboardApp = new Hono();
    const reader = lanes === undefined ? createDailyRecordsReader({
      database: f.db, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: f.clock, personKey: "f".repeat(64), labels: {},
    }) : composeShellLaneReads(lanes, new Uint8Array(32).fill(5)).dailyRecords;
    registerDailyRecordsRoute(app, reader);
    app.onError((error, c) => {
      const failure = failureStatus(error);
      return c.json(failure.body, failure.status);
    });
    const { outcome: _outcome, ...base } = query;
    const selected = { ...base, outcomes: ["pending", "cancelled"], sort: "time-asc" };
    const read = async (selection: unknown) => {
      const response = await app.request("/api/v1/records/daily/search", {
        method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify(selection),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return DailyRecordsWireSchema.parse(await response.json());
    };
    const before = f.db.getMeta();
    const first = await read(selected);
    expect(first.selection).toEqual({ from: base.from, to: base.to, workflow: base.workflow,
      outcomes: ["cancelled", "pending"], sort: "time-asc" });
    expect(first.rows.map(row => row.runId)).toEqual(runIds.slice(0, 100));
    const second = await read({ ...selected, outcomes: ["cancelled", "pending"], offset: 100, selectionDigest: first.selectionDigest });
    expect(second.rows.map(row => row.runId)).toEqual(runIds.slice(100));
    expect(second.totals.records).toBe(105);
    const stalePage = await app.request("/api/v1/records/daily/search", {
      method: "POST", headers: OPERATOR_JSON_HEADERS,
      body: JSON.stringify({ ...selected, sort: "time-desc", offset: 100, selectionDigest: first.selectionDigest }),
    });
    expect(stalePage.status).toBe(503);
    const multi = await read({ ...selected, workflow: undefined, workflowIds: ["separations", "person-lookup"] });
    expect(multi.totals.records).toBe(106);
    expect(new Set(multi.rows.map(row => row.workflowId))).toEqual(new Set(["person-lookup", "separations"]));
    const multiPage = await read({ ...selected, workflow: undefined, workflowIds: ["person-lookup", "separations"],
      offset: 100, selectionDigest: multi.selectionDigest });
    expect(multiPage.rows.map(row => row.runId)).toEqual(runIds.slice(99));
    const sameRows = await read({ ...selected, workflow: undefined, workflowIds: ["person-lookup", "unregistered-fixture"] });
    expect(sameRows.rows).toEqual(first.rows);
    expect(sameRows.selectionDigest).not.toBe(first.selectionDigest);
    const narrowed = await postExport(app, { selection: { ...selected, selectionDigest: sameRows.selectionDigest }, scope: "workbook", format: "xlsx" });
    expect(narrowed.status).toBe(503);
    expect(narrowed.headers.has("content-disposition")).toBe(false);
    for (const scope of ["day", "range", "workbook"] as const) {
      const scopeQuery = scope === "range" ? { ...selected, from: "2026-08-02" } : selected;
      const visible = await read(scopeQuery);
      const selection = { ...scopeQuery, selectionDigest: visible.selectionDigest };
      for (const format of ["csv", "xlsx"] as const) {
        const result = await postExport(app, { selection, scope, format });
        expect(result.status, await result.clone().text()).toBe(200);
        const rows = format === "csv" ? (await result.text()).trimEnd().split("\r\n").slice(1).map(line => line.split(","))
          : (await readXlsxFile(Buffer.from(await result.arrayBuffer()))).flatMap(sheet => sheet.data.slice(1));
        expect(rows).toHaveLength(scope === "day" ? 105 : scope === "range" ? 106 : 107);
        expect(rows.every(row => row[1] === "Person Lookup" && ["Pending", "Cancelled"].includes(String(row[2])))).toBe(true);
        const selectedDay = rows.filter(row => row[0] === "2026-08-03");
        expect(selectedDay[0]?.[12]).toBe("2026-08-03T18:00:00.000Z");
        expect(selectedDay.at(-1)?.[2]).toBe("Cancelled");
        expect(JSON.stringify(rows)).not.toContain(cancelled);
        const stale = await postExport(app, { selection: { ...selection, sort: "time-desc" }, scope, format });
        expect(stale.status).toBe(503);
        expect(stale.headers.has("content-disposition")).toBe(false);
        expect((await postExport(app, { selection: { ...selection, outcomes: ["pending", "failed"] }, scope, format })).status).toBe(503);
        expect((await postExport(app, { selection: { ...selection, workflow: undefined,
          workflowIds: ["person-lookup", "separations"] }, scope, format })).status).toBe(400);
      }
    }
    expect(f.db.getMeta()).toEqual(before);
  } finally {
    await lanes?.close();
    await f.dispose();
  }
});
