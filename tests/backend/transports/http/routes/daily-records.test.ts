import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { registerDailyRecordsRoute } from "../../../../../src/backend/transports/http/routes/daily-records.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { DailyRecordsWireSchema } from "../../../../../src/models/dashboard/daily-records.js";
import { DailyRecordsRunUnreadableError } from "../../../../../src/backend/runs/commands/refusals.js";
import { ReadLaneReadError, type DashboardReadLanes } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { composeShellLaneReads } from "../../../../../src/backend/app/composition/dashboard/shell.js";
import { dailyRecordsLabels } from "../../../../../src/backend/app/composition/dashboard/shell-reads.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";

it("sends canonical lane inputs for absent options, addressed filters and pagination", async () => {
  const app: DashboardApp = new Hono();
  const selection = { from: "2026-08-03", to: "2026-08-03" };
  const query = { month: "2026-08", ...selection };
  const selectionDigest = "a".repeat(64);
  const response = DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: selection.to, month: query.month, coverage: { firstDay: null, lastDay: null },
    workflows: [], selection, selectionDigest, totals: { records: 0, distinctPeople: 0, identified: 0, unidentified: 0, restricted: 0, olderFormat: 0, notVerified: 0 },
    offset: 0, nextOffset: null, rows: [],
  });
  const calls: { name: string; args: unknown }[] = [];
  const lanes: DashboardReadLanes = {
    ready: Promise.resolve(), close: () => Promise.resolve(),
    status: () => ({ walPeakBytes: 0, checkpoints: [], restarts: 0, retryPending: false, bootMs: [] }),
    read(definition, args) {
      const parsed = definition.args.parse(args);
      canonicalJsonStringify({ lane: definition.lane, read: definition.id, args: parsed });
      calls.push({ name: definition.name, args: parsed });
      return Promise.resolve({ body: JSON.stringify(definition.name === "daily-records-export" ? [] : response),
        position: { source: "fixture", schemaVersion: 1, schemaCookie: 1, authorityGeneration: 1, changeLogSeq: 1,
          timelineThrough: null, processRevision: null, validUntil: null }, cached: false, beginSeq: 1 });
    },
  };
  registerDailyRecordsRoute(app, composeShellLaneReads(lanes, new Uint8Array(32).fill(5)).dailyRecords);
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const filtered = { ...query, workflow: "person-lookup", outcome: "pending" };
  for (const addressed of [query, filtered, { ...filtered, selectionDigest, offset: "100" }]) {
    const result = await app.request(`/api/v1/records/daily?${new URLSearchParams(addressed)}`);
    expect(result.status, await result.clone().text()).toBe(200);
    expect(await result.json()).toEqual(response);
  }
  for (const addressed of [{ ...query, workflow: "person-lookup", selectionDigest }, { ...filtered, selectionDigest }]) {
    const request = { selection: addressed, scope: "day", format: "csv" };
    const result = await app.request("/api/v1/records/daily/export", { method: "POST",
      headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(request) });
    expect(result.status).toBe(409);
    expect(calls.at(-1)).toStrictEqual({ name: "daily-records-export", args: { request, personKey: "05".repeat(32), labels: dailyRecordsLabels } });
  }
  expect(calls.slice(0, 3)).toStrictEqual([query, filtered, { ...filtered, selectionDigest, offset: 100 }].map(addressed => ({
    name: "daily-records", args: { query: addressed, personKey: "05".repeat(32), labels: dailyRecordsLabels },
  })));
  expect(calls).toHaveLength(5);
});

it("reconstructs a named-run lane failure without the original cause text", async () => {
  const app: DashboardApp = new Hono();
  const runId = "00000000-0000-4000-8000-000000000088";
  const message = `Daily records could not read run ${runId} (emergency-contact). Open that run's Logs.`;
  const lanes: DashboardReadLanes = {
    ready: Promise.resolve(), close: () => Promise.resolve(),
    status: () => ({ walPeakBytes: 0, checkpoints: [], restarts: 0, retryPending: false, bootMs: [] }),
    read() {
      return Promise.reject(new ReadLaneReadError(message, "DAILY_RECORDS_RUN_UNREADABLE"));
    },
  };
  registerDailyRecordsRoute(app, composeShellLaneReads(lanes, new Uint8Array(32).fill(5)).dailyRecords);
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const result = await app.request("/api/v1/records/daily?month=2026-08&from=2026-08-03&to=2026-08-03");
  const body = await result.json() as { code: string; message: string };
  expect(result.status).toBe(500);
  expect(body).toMatchObject({ code: "DAILY_RECORDS_RUN_UNREADABLE", message });
});

it("passes one typed selection to the profile reader and refuses caller-selected authority", async () => {
  const app: DashboardApp = new Hono();
  const response = DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: "2026-08-03", month: "2026-08", coverage: { firstDay: null, lastDay: null },
    workflows: [], selection: { from: "2026-08-03", to: "2026-08-03" }, selectionDigest: "a".repeat(64),
    totals: { records: 0, distinctPeople: 0, identified: 0, unidentified: 0, restricted: 0, olderFormat: 0, notVerified: 0 }, offset: 0, nextOffset: null, rows: [],
  });
  const read = vi.fn(() => Promise.resolve(JSON.stringify(response)));
  registerDailyRecordsRoute(app, { read });
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const path = "/api/v1/records/daily?month=2026-08&from=2026-08-03&to=2026-08-03&offset=0";
  const result = await app.request(path);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual(response);
  expect(read).toHaveBeenCalledWith({ month: "2026-08", ...response.selection, offset: 0 }, expect.any(AbortSignal));
  for (const suffix of ["&offset=1", "&profile=other", "&search=synthetic"]) {
    expect((await app.request(path + suffix)).status).toBe(400);
  }
  expect(read).toHaveBeenCalledTimes(1);
});

it("takes a search only from a same-origin JSON body and keeps a refused text out of the answer", async () => {
  const app: DashboardApp = new Hono();
  const read = vi.fn(() => Promise.resolve("{}"));
  registerDailyRecordsRoute(app, { read });
  const query = { month: "2026-08", from: "2026-08-03", to: "2026-08-03", search: "synthetic person" };
  const send = (body: unknown, origin = "http://localhost") => app.request("/api/v1/records/daily/search", { method: "POST",
    headers: { host: "localhost", origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await send(query, "https://example.test")).status).toBe(403);
  for (const refused of [{ ...query, profile: "other" }, { ...query, search: "synthetic ".repeat(30) }, { ...query, search: "synthetic ".repeat(500) }]) {
    const answer = await send(refused);
    expect(answer.status).toBe(400);
    expect(await answer.text()).not.toContain("synthetic");
  }
  expect(read).not.toHaveBeenCalled();
  const answer = await send(query);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(read).toHaveBeenCalledWith(query, expect.any(AbortSignal));
});

it("admits only same-origin JSON exports of a digest-bound workflow", async () => {
  const app: DashboardApp = new Hono();
  const read = vi.fn();
  const readExport = vi.fn(() => Promise.resolve([]));
  registerDailyRecordsRoute(app, { read, readExport });
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const selection = { month: "2026-08", from: "2026-08-03", to: "2026-08-03", workflow: "person-lookup",
    selectionDigest: "a".repeat(64) };
  const payload = { selection, scope: "day", format: "csv" };
  const send = (body: unknown = payload, origin = "http://localhost", mediaType = "application/json") =>
    app.request("/api/v1/records/daily/export", { method: "POST",
      headers: { host: "localhost", origin, "content-type": mediaType }, body: JSON.stringify(body) });
  expect((await send(payload, "https://example.test")).status).toBe(403);
  expect((await send(payload, "http://localhost", "text/plain")).status).toBe(415);
  expect((await send({ ...payload, selection: { ...selection, workflow: undefined } })).status).toBe(400);
  expect((await send({ ...payload, selection: { ...selection, profile: "other" } })).status).toBe(400);
  expect((await send({ ...payload, selection: { ...selection, selectionDigest: undefined } })).status).toBe(400);
  expect((await send({ ...payload, padding: "x".repeat(4_096) })).status).toBe(400);
  expect((await send({ ...payload, selection: { ...selection, to: "2026-08-04" } })).status).toBe(400);
  expect(readExport).not.toHaveBeenCalled();
  expect((await send()).status).toBe(409);
  expect(readExport).toHaveBeenCalledWith(payload, expect.any(AbortSignal));
});

it("names the unreadable run in the day response and keeps the cause text out", async () => {
  const app: DashboardApp = new Hono();
  const runId = "00000000-0000-4000-8000-000000000099";
  const read = vi.fn(() => Promise.reject(new DailyRecordsRunUnreadableError({ runId, workflow: "emergency-contact" },
    new Error("daily-records-checkpoint-identity-mismatch"))));
  registerDailyRecordsRoute(app, { read });
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const result = await app.request("/api/v1/records/daily?month=2026-08&from=2026-08-03&to=2026-08-03");
  const body = await result.json() as { code: string; message: string };
  expect(result.status).toBe(500);
  expect(body.code).toBe("DAILY_RECORDS_RUN_UNREADABLE");
  expect(body.message).toBe(`Daily records could not read run ${runId} (emergency-contact). Open that run's Logs.`);
  expect(JSON.stringify(body)).not.toContain("daily-records-checkpoint-identity-mismatch");
});

it("accepts canonical grouped filters only in the guarded Records POST body", async () => {
  const app: DashboardApp = new Hono();
  const read = vi.fn(() => Promise.resolve("{}"));
  registerDailyRecordsRoute(app, { read });
  app.onError((error, c) => {
    const failure = failureStatus(error);
    return c.json(failure.body, failure.status);
  });
  const query = { month: "2026-08", from: "2026-08-03", to: "2026-08-03",
    workflowIds: ["separations", "person-lookup"], outcomes: ["pending", "cancelled"], sort: "person-asc" };
  const send = (body: unknown) => app.request("/api/v1/records/daily/search", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(body),
  });
  for (const filters of ["workflowIds=person-lookup&workflowIds=separations", "outcomes=pending&outcomes=cancelled"]) {
    expect((await app.request(`/api/v1/records/daily?month=2026-08&from=2026-08-03&to=2026-08-03&${filters}`)).status).toBe(400);
  }
  for (const refused of [{ ...query, workflow: "person-lookup" }, { ...query, outcome: "pending" },
    { ...query, outcomes: ["pending", "pending"] }, { ...query, workflowIds: ["person-lookup", "person-lookup"] }]) {
    expect((await send(refused)).status).toBe(400);
  }
  expect(read).not.toHaveBeenCalled();
  expect((await send(query)).status).toBe(200);
  expect(read).toHaveBeenCalledWith({ ...query, workflowIds: ["person-lookup", "separations"], outcomes: ["cancelled", "pending"] }, expect.any(AbortSignal));
});
