import { describe, expect, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { DailyRecordsQuerySchema } from "../../../../src/models/dashboard/daily-records.js";
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_WORKFLOW } from "../../../support/fixtures/dashboard/daily-records-fixture.js";

const query = DailyRecordsQuerySchema.parse({ month: "2026-12", from: "2026-12-21", to: "2026-12-21", workflow: RECORD_WORKFLOW, offset: 100, selectionDigest: RECORD_DIGEST });

describe("daily records client", () => {
  it("reads exactly the selected digest-bound page", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(dailyRecordsFixture(query)));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    const result = await client.dailyRecords(query);
    expect(result.rows).toHaveLength(1);
    expect(result.totals).toEqual({ records: 101, distinctPeople: 1, unidentified: 2 });
    const [url, options] = fetchImpl.mock.calls[0] ?? [];
    expect(new URL(url ?? "").pathname).toBe("/api/v1/records/daily");
    expect(Object.fromEntries(new URL(url ?? "").searchParams)).toEqual({ ...query, offset: "100" });
    expect(new Headers(options?.headers).has("x-relay-tab")).toBe(true);
  });

  it.each(["scope", "digest", "offset", "month", "rows", "extra"] as const)("rejects a mismatched %s response", async kind => {
    const wire = dailyRecordsFixture(query);
    const wrong = {
      scope: { ...wire, selection: { ...wire.selection, from: "2026-12-20" } },
      digest: { ...wire, selectionDigest: "c".repeat(64) },
      offset: { ...wire, offset: 0 },
      month: { ...wire, month: "2026-11" },
      rows: { ...wire, rows: [] },
      extra: { ...wire, unexpected: true },
    }[kind];
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json(wrong) });
    await expect(client.dailyRecords(query)).rejects.toMatchObject({ kind: kind === "extra" ? "schema" : "protocol" });
  });

  it.each(["day", "range", "workbook"] as const)("downloads an explicit %s export through authenticated transport", async scope => {
    const { offset: _offset, ...selection } = query;
    const request = { selection: { ...selection, ...(scope === "range" ? { to: "2026-12-22" } : {}), workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) }, scope, format: "csv" as const };
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response("synthetic", {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="daily-records.csv"' },
    }));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    const result = await client.exportDailyRecords(request);
    expect(result.filename).toBe("daily-records.csv");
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
      { state: "error", code: "SYNTHETIC_STALE_SELECTION", message: "Refresh the selection.", retryable: false }, { status: 409 },
    ));
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl });
    await expect(client.exportDailyRecords({ selection, scope: "workbook", format: "csv" })).rejects.toMatchObject({
      kind: "http", status: 409, code: "SYNTHETIC_STALE_SELECTION", retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses an unsafe filename", async () => {
    const { offset: _offset, ...selection } = query;
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => new Response("synthetic", {
      headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="../daily.csv"' },
    }) });
    await expect(client.exportDailyRecords({ selection: { ...selection, workflow: RECORD_WORKFLOW, selectionDigest: FingerprintSchema.parse(RECORD_DIGEST) }, scope: "day", format: "csv" })).rejects.toMatchObject({ kind: "protocol" });
  });
});
