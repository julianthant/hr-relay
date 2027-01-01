import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { DailyRecordsQuerySchema } from "../../../../src/models/dashboard/daily-records.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../../src/models/dashboard/xlsx-documents.js";
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_TOTALS, RECORD_WORKFLOW } from "../../../support/fixtures/dashboard/daily-records-fixture.js";

const query = DailyRecordsQuerySchema.parse({ month: "2026-12", from: "2026-12-21", to: "2026-12-21", workflow: RECORD_WORKFLOW, offset: 100, selectionDigest: RECORD_DIGEST });
const day = { month: query.month, from: query.from, to: query.to };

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

  it("sends canonical grouped filters with their sort in a guarded body and checks the echoed selection and membership", async () => {
    const input = DailyRecordsQuerySchema.parse({ ...day, offset: 100, selectionDigest: RECORD_DIGEST,
      workflowIds: ["separations", RECORD_WORKFLOW], outcomes: ["pending", "completed"], sort: "person-asc" });
    const response = dailyRecordsFixture(input);
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(response));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    expect(await client.dailyRecords(input)).toEqual(response);
    const [url, options] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://fixture.test/api/v1/records/daily/search");
    expect(options?.method).toBe("POST");
    expect(await new Response(options?.body).json()).toEqual({ ...input, workflowIds: [RECORD_WORKFLOW, "separations"], outcomes: ["completed", "pending"] });
    const [row] = response.rows;
    const stale = [
      { ...response, selection: { ...response.selection, sort: "person-desc" } },
      { ...response, selection: { ...response.selection, workflowIds: [RECORD_WORKFLOW, "ocr"] } },
      { ...response, selection: { ...response.selection, outcomes: ["completed", "failed"] } },
      { ...response, rows: [{ ...row, workflowId: "ocr" }] },
      { ...response, rows: [{ ...row, outcome: "failed" }] },
    ];
    for (const value of stale) {
      fetchImpl.mockResolvedValueOnce(Response.json(value));
      await expect(client.dailyRecords(input)).rejects.toMatchObject({ kind: "protocol" });
    }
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
    const selection = { ...day, ...(scope === "range" ? { to: "2026-12-22" } : {}), workflow: RECORD_WORKFLOW,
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
    const selection = { ...day, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) };
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => exportResponse("csv", { [header]: value }) });
    await expect(client.exportDailyRecords({ selection, scope: "day", format: "csv" })).rejects.toMatchObject({ kind: "schema" });
  });
});
