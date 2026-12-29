import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { FingerprintSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { DailyRecordsQuerySchema, type DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../../src/models/dashboard/xlsx-documents.js";
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_TOTALS, RECORD_WORKFLOW } from "../../../support/fixtures/dashboard/daily-records-fixture.js";

const query = DailyRecordsQuerySchema.parse({ month: "2026-12", from: "2026-12-21", to: "2026-12-21", workflow: RECORD_WORKFLOW, offset: 100, selectionDigest: RECORD_DIGEST });
const day = { month: query.month, from: query.from, to: query.to };
const SEPARATIONS = WorkflowIdSchema.parse("separations");

function exportResponse(format: "csv" | "xlsx", overrides?: Record<string, string>) {
  const body = "synthetic";
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return new Response(body, { headers: {
    "content-type": format === "csv" ? "text/csv; charset=utf-8" : OPERATOR_XLSX_MEDIA_TYPE,
    "content-disposition": `attachment; filename="daily-records.${format}"`,
    "content-length": String(body.length), etag: `"${hash(body)}"`, "x-selection-digest": hash(RECORD_DIGEST), ...overrides,
  } });
}

describe("daily records client", () => {
  it("reads exactly the selected digest-bound page", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(dailyRecordsFixture(query)));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    const result = await client.dailyRecords(query);
    expect(result.rows).toHaveLength(1);
    expect(result.totals).toEqual(RECORD_TOTALS);
    const [url, options] = fetchImpl.mock.calls[0] ?? [];
    expect(new URL(url ?? "").pathname).toBe("/api/v1/records/daily");
    expect(Object.fromEntries(new URL(url ?? "").searchParams)).toEqual({ ...query, offset: "100" });
    expect(new Headers(options?.headers).has("x-relay-tab")).toBe(true);
  });

  it("sends a search in the body and leaves it out of the address", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(dailyRecordsFixture(query)));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    await client.dailyRecords({ ...query, search: "synthetic" });
    const [url, options] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://fixture.test/api/v1/records/daily/search");
    expect(options?.method).toBe("POST");
    expect(await new Response(options?.body).json()).toEqual({ ...query, search: "synthetic" });
  });

  it.each<{ name: string; method: string; filters: Partial<DailyRecordsQuery>; sent: object }>([
    { name: "a chosen sort", method: "GET", filters: { workflow: RECORD_WORKFLOW, sort: "result-asc" }, sent: { workflow: RECORD_WORKFLOW, sort: "result-asc" } },
    { name: "the default sort", method: "GET", filters: { outcome: "completed", sort: "time-desc" }, sent: { outcome: "completed" } },
    { name: "several workflows", method: "POST", filters: { workflowIds: [SEPARATIONS, RECORD_WORKFLOW], outcome: "completed", sort: "person-desc" },
      sent: { workflowIds: [RECORD_WORKFLOW, SEPARATIONS], outcome: "completed", sort: "person-desc" } },
    { name: "several results", method: "POST", filters: { workflow: RECORD_WORKFLOW, outcomes: ["failed", "completed"] },
      sent: { workflow: RECORD_WORKFLOW, outcomes: ["completed", "failed"] } },
  ])("reads $name with one canonical $method selection", async ({ method, filters, sent }) => {
    const input = { ...day, ...filters };
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(dailyRecordsFixture(input)));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    expect((await client.dailyRecords(input)).selection).toEqual({ from: day.from, to: day.to, ...sent });
    const [address, options] = fetchImpl.mock.calls[0] ?? [];
    const { pathname, searchParams } = new URL(address ?? "");
    expect(options?.method ?? "GET").toBe(method);
    expect(pathname).toBe(method === "POST" ? "/api/v1/records/daily/search" : "/api/v1/records/daily");
    expect(Object.fromEntries(searchParams)).toEqual(method === "POST" ? {} : { ...day, ...sent });
    if (method === "POST") expect(await new Response(options?.body).json()).toEqual({ ...day, ...sent });
  });

  it.each([
    { name: "an echoed sort", selection: { sort: "person-desc" } },
    { name: "a missing sort", selection: { sort: undefined } },
    { name: "another workflow group", selection: { workflowIds: [RECORD_WORKFLOW, "work-study"] } },
    { name: "one workflow for the group", selection: { workflowIds: undefined, workflow: RECORD_WORKFLOW } },
    { name: "a wider result group", selection: { outcomes: ["cancelled", "completed", "failed"] } },
    { name: "a row from another workflow", row: { workflowId: "work-study" } },
    { name: "a row with another result", row: { outcome: "cancelled" } },
  ])("accepts the grouped answer and rejects $name", async ({ selection, row }) => {
    const asked: DailyRecordsQuery = { ...day, workflowIds: [RECORD_WORKFLOW, SEPARATIONS], outcomes: ["completed", "failed"], sort: "person-asc" };
    const wire = dailyRecordsFixture(asked);
    const [first, ...others] = wire.rows;
    const wrong = { ...wire, selection: { ...wire.selection, ...selection }, rows: [{ ...first, ...row }, ...others] };
    const fetchImpl = vi.fn(async () => Response.json(wrong)).mockResolvedValueOnce(Response.json(wire));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    expect((await client.dailyRecords(asked)).rows).toHaveLength(100);
    await expect(client.dailyRecords(asked)).rejects.toMatchObject({ kind: "protocol" });
  });

  it.each(["scope", "digest", "offset", "month", "rows", "totals", "people", "extra"] as const)("rejects a mismatched %s response", async kind => {
    const wire = dailyRecordsFixture(query);
    const wrong = {
      scope: { ...wire, selection: { ...wire.selection, from: "2026-12-20" } },
      digest: { ...wire, selectionDigest: "c".repeat(64) },
      offset: { ...wire, offset: 0 },
      month: { ...wire, month: "2026-11" },
      rows: { ...wire, rows: [] },
      totals: { ...wire, totals: { ...wire.totals, notVerified: 0 } },
      people: { ...wire, totals: { ...wire.totals, distinctPeople: 98 } },
      extra: { ...wire, unexpected: true },
    }[kind];
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json(wrong) });
    await expect(client.dailyRecords(query)).rejects.toMatchObject({ kind: kind === "extra" ? "schema" : "protocol" });
  });

  const exports = [
    { scope: "day", format: "csv" }, { scope: "range", format: "csv" }, { scope: "workbook", format: "csv" },
    { scope: "day", format: "xlsx" }, { scope: "range", format: "xlsx" }, { scope: "workbook", format: "xlsx" },
  ] as const;

  it.each(exports)("downloads an explicit $scope export as $format through authenticated transport", async ({ scope, format }) => {
    const { offset: _offset, ...visible } = query;
    const selection = { ...visible, ...(scope === "range" ? { to: "2026-12-22" } : {}), workflow: RECORD_WORKFLOW,
      selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const request = { selection, scope, format };
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => exportResponse(format));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    const result = await client.exportDailyRecords(request);
    expect(result.filename).toBe(`daily-records.${format}`);
    const [url, options] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://fixture.test/api/v1/records/daily/export");
    expect(options?.method).toBe("POST");
    expect(typeof options?.body).toBe("string");
    if (typeof options?.body !== "string") throw new Error("Expected a JSON request");
    expect(JSON.parse(options.body)).toEqual(request);
    expect(new Headers(options?.headers).has("x-relay-tab")).toBe(true);
  });

  it("refuses an export containing a page offset or a multi-day day scope before transport", async () => {
    const selection = { month: query.month, from: query.from, to: query.to, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const fetchImpl = vi.fn(async () => Response.json({}));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    for (const invalid of [{ ...selection, offset: 100 }, { ...selection, to: "2026-12-22" }]) {
      await expect(client.exportDailyRecords({ selection: invalid, scope: "day", format: "csv" })).rejects.toMatchObject({ name: "ZodError" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("exports one workflow with its result group and sort and refuses several workflows before transport", async () => {
    const selection = { ...day, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => exportResponse("csv"));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    await client.exportDailyRecords({ selection: { ...selection, outcomes: ["pending", "completed"], sort: "workflow-asc" }, scope: "day", format: "csv" });
    const sent: unknown = await new Response(fetchImpl.mock.calls[0]?.[1]?.body).json();
    expect(sent).toEqual({ selection: { ...selection, outcomes: ["completed", "pending"], sort: "workflow-asc" }, scope: "day", format: "csv" });
    const several = { ...selection, workflowIds: [RECORD_WORKFLOW, SEPARATIONS] };
    const exportRecords: typeof client.exportDailyRecords = request => client.exportDailyRecords(request);
    await expect(Reflect.apply(exportRecords, undefined, [{ selection: several, scope: "day", format: "csv" }])).rejects.toMatchObject({ name: "ZodError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("propagates an export refusal without retrying the POST", async () => {
    const selection = { month: query.month, from: query.from, to: query.to, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const fetchImpl = vi.fn(async () => Response.json(
      { state: "error", code: "DASHBOARD_SNAPSHOT_OVERTAKEN", message: "Refresh the selection.", retryable: false }, { status: 503 },
    ));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    await expect(client.exportDailyRecords({ selection, scope: "workbook", format: "csv" })).rejects.toMatchObject({
      kind: "http", status: 503, code: "DASHBOARD_SNAPSHOT_OVERTAKEN", retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "unsafe filename", header: "content-disposition", value: 'attachment; filename="../daily.csv"' },
    { name: "wrong selection digest", header: "x-selection-digest", value: "other" },
    { name: "wrong download checksum", header: "etag", value: '"other"' },
    { name: "wrong content length", header: "content-length", value: "1" },
    { name: "wrong media type", header: "content-type", value: OPERATOR_XLSX_MEDIA_TYPE },
  ])("refuses a download with $name", async ({ header, value }) => {
    const { offset: _offset, ...visible } = query;
    const selection = { ...visible, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => exportResponse("csv", { [header]: value }) });
    await expect(client.exportDailyRecords({ selection, scope: "day", format: "csv" })).rejects.toMatchObject({ kind: "schema" });
  });
});

it.each(["GET", "POST"])("waits for visibility before a Records %s and its retry while allowing explicit export", async method => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const show = (state: DocumentVisibilityState) => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  const input = method === "POST" ? { ...query, search: "synthetic" } : query;
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(dailyRecordsFixture(query)))
    .mockImplementationOnce(async url => url.endsWith("/export") ? exportResponse("csv") : Response.json(dailyRecordsFixture(query)))
    .mockRejectedValueOnce(new TypeError("Offline"));
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
  const controller = new AbortController();
  vi.stubGlobal("document", page);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = client.dailyRecords(input, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const selection = { month: query.month, from: query.from, to: query.to, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    await client.exportDailyRecords({ selection, scope: "day", format: "csv" }, new AbortController().signal);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/v1/records/daily/export"]);
    show("visible");
    await vi.advanceTimersByTimeAsync(249);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    show("hidden");
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    show("visible");
    expect((await result).offset).toBe(100);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchImpl.mock.calls.slice(1)) {
      expect(init?.method ?? "GET").toBe(method);
      if (method === "POST") expect(await new Response(init?.body).json()).toEqual(input);
      else expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ ...query, offset: "100" });
    }
  } finally {
    controller.abort();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
