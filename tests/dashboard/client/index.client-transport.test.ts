import { zeroMatchSearchPage } from "../../support/helpers/dashboard/search-page-fixtures.js";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe,it } from "vitest";
import { applyDashboardDayPatch,createDashboardClient,DashboardClientError } from "../../../src/dashboard/client/index.js";

import type { DashboardDayPatch } from "../../../src/dashboard/client/queries/day-state.js";
import { type DashboardDayWire } from "../../../src/models/dashboard/projection.js";

const DAY = "2026-08-03";
const HASH_D = "d".repeat(64);
const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";

const { surfaceOf: surfaceInput, dayOf: dayInput } = createClientDayFixtures(DAY, HASH_D);

function surfaceOf(rowRevision: number, status = "queued"): Record<string, unknown> {
  return surfaceInput(RUN_ID, rowRevision, "EID 10873698", status);
}

function dayOf(surfaces: readonly Record<string, unknown>[]): DashboardDayWire {
  return dayInput(surfaces, "pc:1");
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function measuredSearchPage(resultPatch: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return {
    wireVersion: 1,
    generatedAt: "2026-08-28T16:00:00.000Z",
    snapshot: {
      authorityGeneration: 19,
      order: "match-strength/enqueued-desc/run-id-asc:v2",
      token: "test-snapshot-token",
    },
    totalMatches: 1,
    coverage:{matched:1,subjectUnavailable:1,actorUnavailable:1,candidateLimit:10000},
    results: [{
      runId: RUN_ID,
      traceId: "sp-160000-3b8f",
      workflowId: "separations",
      registration: {
        state: "registered",
        label: "Separations",
        code: "sp",
        categoryId: "separation",
      },
      partitionDay: "2026-08-28",
      state: "parked-gate",
      shape: "single",
      dryRun: true,
      priority: "interactive",
      systems: ["kuali", "new-kronos", "ucpath"],
      runNumber: { state: "absent", reason: "No run number is recorded for this fixture." },
      retryOf: { state: "absent", reason: "this run is not a retry" },
      enqueuedAt: "2026-08-28T16:00:00.000Z",
      endedAt: { state: "absent", reason: `run ${RUN_ID} is parked-gate, not terminal` },
      metadata:{subject:{state:"unavailable",reason:"declaration-unavailable"},actor:{state:"unavailable",reason:"not-recorded"},version:1,failureCode:null,evidence:{receipt:false,failure:false,diagnostic:false}},
      match: { field: "workflow", strength: "exact" },
      ...resultPatch,
    }],
    nextCursor: { state: "absent", reason: "the snapshot has no later matching run" },
  };
}

describe("day-state patch application", () => {
  it("replaces by identity, keeps counts untouched, and dedupes stale revisions", () => {
    const day = dayOf([surfaceOf(2)]);
    const replaced = applyDashboardDayPatch(day, {
      operation: "replace-queue-surface",
      target: { runId: RUN_ID, rowRevision: 3 },
      replacement: surfaceOf(3),
    } as unknown as DashboardDayPatch);
    assert.equal(replaced.queueSurfaces[0].rowRevision, 3);
    assert.deepEqual(replaced.workflowCounts, day.workflowCounts);

    const stale = applyDashboardDayPatch(replaced, {
      operation: "replace-queue-surface",
      target: { runId: RUN_ID, rowRevision: 2 },
      replacement: surfaceOf(2),
    } as unknown as DashboardDayPatch);
    assert.equal(stale.queueSurfaces[0].rowRevision, 3);
  });

  it("treats a patch for an unheld run as a protocol failure, never an insert", () => {
    const empty = dayOf([]);
    assert.throws(
      () => applyDashboardDayPatch(empty, {
        operation: "replace-queue-surface",
        target: { runId: RUN_ID, rowRevision: 1 },
        replacement: surfaceOf(1),
      } as unknown as DashboardDayPatch),
      (error: unknown) => error instanceof DashboardClientError && error.kind === "protocol",
    );
  });
});

describe("typed queries and error normalization", () => {
  it("posts a strict XLSX selection and returns its evidenced attachment headers with bytes", async () => {
    const workbookBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const digest = createHash("sha256").update(workbookBytes).digest("hex");
    let method = "";
    let body = "";
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: (_input, init) => {
        method = init?.method ?? "GET";
        if (typeof init?.body !== "string") throw new Error("XLSX request body must be JSON text");
        body = init.body;
        return Promise.resolve(new Response(workbookBytes, {
          status: 200,
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": "attachment; filename=\"hr-activity-2026-08-01_2026-08-28.xlsx\"",
            "content-length": String(workbookBytes.byteLength),
            etag: `"${digest}"`,
            "x-operator-export-id": "00020002-0002-4002-8002-000200020002",
            "x-selection-digest":createHash("sha256").update("as1.test.token").digest("hex"),
          },
        }));
      },
    });

    const download = await client.exportXlsx({
      requestVersion:3, selection: { kind: "activity", from: "2026-08-01", to: "2026-08-28", snapshotToken:"as1.test.token" },
    });

    assert.equal(method, "POST");
    assert.deepEqual(JSON.parse(body), {
      requestVersion:3, selection: { kind: "activity", from: "2026-08-01", to: "2026-08-28", snapshotToken:"as1.test.token" },
    });
    assert.equal(download.filename, "hr-activity-2026-08-01_2026-08-28.xlsx");
    assert.equal(download.sha256, digest);
    assert.deepEqual(new Uint8Array(download.bytes), workbookBytes);
  });

  it("encodes and parses the strict cross-date search contract", async () => {
    let requested = "";
    const queryText = "x".repeat(160);
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: (input) => {
        requested = String(input);
        return Promise.resolve(jsonResponse(200, zeroMatchSearchPage()));
      },
    });

    const page = await client.searchRuns({
      q: queryText,
      scope: "workflow",
      facets: { day: "2026-08-28", dryRun: true, system: "ucpath" },
      limit: 50,
    });

    assert.equal(page.totalMatches, 0);
    assert.match(requested, /\/api\/v1\/search\?/);
    assert.equal(new URL(requested).searchParams.get("q"), queryText);
    assert.match(requested, /day=2026-08-28/);
    assert.match(requested, /dryRun=true/);
    assert.match(requested, /limit=50/);
  });

  it("rejects malformed and unknown cross-date search response bodies", async () => {
    const validPage = zeroMatchSearchPage();
    const bodies = [
      { wireVersion: 1 },
      { ...validPage, unknownAuthorityFact: true },
    ];
    let call = 0;
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => Promise.resolve(jsonResponse(200, bodies[call++])),
    });

    for (let index = 0; index < bodies.length; index += 1) {
      await assert.rejects(
        client.searchRuns({ q: "person-lookup" }),
        (error: unknown) => error instanceof DashboardClientError && error.kind === "schema",
      );
    }
  });

  it("accepts a non-empty page from the measured search corpus", async () => {
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => Promise.resolve(jsonResponse(200, measuredSearchPage({}))),
    });

    const page = await client.searchRuns({ q: "separations" });

    assert.deepEqual(page.results[0]?.registration, {
      state: "registered",
      label: "Separations",
      code: "sp",
      categoryId: "separation",
    });
  });

  it("accepts expanded typed metadata and still rejects malformed dimensions", async () => {
    const foreignResults = [
      { workflowId: "person-lookup" },
      {
        registration: {
          state: "registered",
          label: "Person lookup",
          code: "pl",
          categoryId: "search",
        },
      },
      { state: "queued" },
      { shape: "preview" },
      { dryRun: false },
      { systems: ["ucpath"] },
      { systems: ["crm", "kuali", "new-kronos", "ucpath"] },
    ];

    for (const result of foreignResults) {
      const client=createDashboardClient({baseUrl:"http://bff.test",fetchImpl:()=>Promise.resolve(jsonResponse(200,measuredSearchPage(result)))});
      assert.equal((await client.searchRuns({q:"separations"})).results.length,1);
    }
    for(const result of [{workflowId:""},{registration:{state:"guessed"}},{state:"invented"},{shape:"batch"},{dryRun:"false"},{systems:["unknown"]},{metadata:{subject:"raw"}}]) {
      const client=createDashboardClient({baseUrl:"http://bff.test",fetchImpl:()=>Promise.resolve(jsonResponse(200,measuredSearchPage(result)))});
      await assert.rejects(client.searchRuns({q:"separations"}),(error:unknown)=>error instanceof DashboardClientError&&error.kind==="schema");
    }
  });

  it("refuses an invalid cross-date search query before sending it", async () => {
    let requests = 0;
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => {
        requests += 1;
        return Promise.resolve(jsonResponse(200, {}));
      },
    });

    const queryWithUnmeasuredPriority = {
      q: "separations",
      facets: { day: "2026-08-28", priority: "interactive" },
    };
    await assert.rejects(client.searchRuns({ q: "x".repeat(161) }));
    await assert.rejects(client.searchRuns(queryWithUnmeasuredPriority));
    assert.equal(requests, 0);
  });

  it("parses a valid day and rejects a contract-violating body as a schema error", async () => {
    const valid = dayOf([surfaceOf(1)]);
    let call = 0;
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => {
        call += 1;
        return Promise.resolve(jsonResponse(200, call === 1 ? valid : { ...valid, queueSurfaces: [{ bogus: true }] }));
      },
    });
    const day = await client.dashboardDay(DAY);
    assert.equal(day.queueSurfaces.length, 1);
    await assert.rejects(
      client.dashboardDay(DAY),
      (error: unknown) => error instanceof DashboardClientError && error.kind === "schema",
    );
  });

  it("carries the server's typed wire error through as an http error", async () => {
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => Promise.resolve(jsonResponse(404, {
        state: "error", code: "TARGET_NOT_FOUND", message: "run x does not exist", retryable: false,
      })),
    });
    await assert.rejects(
      client.runDetail(RUN_ID),
      (error: unknown) => error instanceof DashboardClientError
        && error.kind === "http" && error.status === 404 && error.code === "TARGET_NOT_FOUND",
    );
  });

  it("normalizes transport failure as a retryable network error and validates requests before sending", async () => {
    let requests = 0;
    const client = createDashboardClient({
      baseUrl: "http://bff.test",
      fetchImpl: () => {
        requests += 1;
        return Promise.reject(new Error("ECONNREFUSED"));
      },
    });
    await assert.rejects(
      client.bootstrap(),
      (error: unknown) => error instanceof DashboardClientError && error.kind === "network" && error.retryable,
    );
    await assert.rejects(client.executeCommand({ family: "start" }), /invalid/i);
    assert.equal(requests, 1);
  });
});

