
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { z } from "zod";
import { RequestIdentityRefusedError } from "../../../../../src/backend/runs/commands/refusals.js";
import { AuthoritySnapshotChangedError, DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { ModelRefusalError } from "../../../../../src/backend/storage/sqlite/read-model/refusal-cause.js";
import { DashboardClientDisconnectedError } from "../../../../../src/backend/transports/http/http-server.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { PreflightRunnerTimeoutError } from "../../../../../src/models/preflight/preflight.js";
import { PreflightCheckIdSchema } from "../../../../../src/models/preflight/preflight-contract.js";
import { DAY } from "../../../../support/helpers/backend/dashboard-harness.js";
import { UUID_4 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

describe("BFF spine flow (start plan -> kernel -> spans -> projection)", () => {
  it("logs a run-detail 500 cause without retaining the thrown message or request values", async () => {
    const cause = new TypeError("Quillan, Petra; fictional private record");
    cause.stack = "TypeError: private record\n    at query (/private/project/src/backend/runs/queries/run-detail.ts:42:7)";
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    vi.spyOn(h.projection, "runFold").mockImplementation(() => { throw cause; });
    const response = await h.app.request(`/api/v1/runs/${UUID_4}`);
    assert.equal(response.status, 500);
    assert.deepEqual(await json(response), {
      state: "error", code: "INTERNAL_FAILURE", message: ERROR_CATALOG.INTERNAL_FAILURE.text, retryable: false,
    });
    const records = logs.debug();
    const diagnostics = records.flatMap(record => record.payload.kind === "debug" && record.payload.event.reason === "request-cause" ? [record.payload.event] : []);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.message, "TypeError");
    assert.equal(diagnostics[0]?.code, "ROW_REFUSAL_UNDESCRIBED");
    assert.equal(diagnostics[0]?.stack, "TypeError\n    at src/backend/runs/queries/run-detail.ts:42:7");
    assert.equal(diagnostics[0]?.status, 500);
    assert.equal(/Quillan|Petra|private record/u.test(JSON.stringify(diagnostics)), false);
  });

  it.each([
    { label: "timed-out", cause: new DOMException("fictional private record", "TimeoutError"), detail: "TimeoutError" },
    { label: "refused", cause: new ModelRefusalError({ detail: "body-limit-exceeded" }), detail: "body-limit-exceeded" },
  ])("names the refusal detail in the log row of a $label run read", async ({ cause, detail }) => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    vi.spyOn(h.projection, "runFold").mockImplementation(() => { throw new DashboardReadModelError(cause); });
    const response = await h.app.request(`/api/v1/runs/${UUID_4}`);
    assert.equal(response.status, 503);
    const rows = logs.debug().flatMap(record => record.payload.kind === "debug" && record.payload.event.reason === "request-cause" ? [record.payload.event] : []);
    assert.equal(rows.filter(row => row.message?.endsWith(`; ${detail}`)).length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /fictional private record/u);
  });

  it.each(["/api/v1/commands", "/api/v1/commands/bulk"])("returns fixed text for malformed JSON at %s and logs the private cause", async (path) => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    const response = await h.app.request(path, {
      method: "POST", headers: OPERATOR_JSON_HEADERS, body: "fixture invalid JSON",
    });

    assert.equal(response.status, 500);
    assert.deepEqual(await json(response), {
      state: "error", code: "INTERNAL_FAILURE", message: "The command request body must be valid JSON.", retryable: false,
    });
    const records = logs.debug();
    const diagnostics = records.flatMap(record => record.payload.kind === "debug" && record.payload.event.reason === "request-cause" ? [record.payload.event] : []);
    assert.ok(diagnostics.some(event => event.message === "SyntaxError" && event.status === 500));
    assert.doesNotMatch(JSON.stringify(diagnostics), /fixture invalid JSON/u);
  });

  it.each([
    { error: () => new Error("quillan-petra-123456789: fictional private record"), code: "ROW_REFUSAL_UNDESCRIBED", label: "empty", rows: 1 },
    { error: () => new RangeError("quillan-petra-123456789"), code: "ROW_REFUSAL_UNDESCRIBED", label: "untyped", rows: 1 },
    { error: () => Object.assign(new Error("quillan-petra-123456789"), { code: "ERR_SQLITE_ERROR", errcode: 5 }), code: "ROW_REFUSAL_UNDESCRIBED", label: "native SQLite", rows: 1 },
    { error: () => Object.assign(new Error("quillan-petra-123456789"), { code: "ERR_SQLITE_ERROR" }), code: "ROW_REFUSAL_UNDESCRIBED", label: "unapproved token", rows: 1 },
    { error: () => Object.assign(new Error("PRIVATE_MESSAGE"), { code: "PRIVATE_RUNTIME_TOKEN" }), code: "ROW_REFUSAL_UNDESCRIBED", label: "private lookalike", rows: 1 },
    { error: () => new Error("PRIVATE_MESSAGE", { cause: new z.ZodError([]) }), code: "SCHEMA_INVALID", label: "nested schema", rows: 2 },
  ])("names the $label request cause without its message's leading token", async ({ error, code, rows }) => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    vi.spyOn(h.projection, "runFold").mockImplementation(() => { throw error(); });
    assert.equal((await h.app.request(`/api/v1/runs/${UUID_4}`)).status, 500);
    const events = logs.debug()
      .flatMap(record => record.payload.kind === "debug" ? [record.payload.event] : []);
    const outcome = events.find(event => event.reason === "operation-failed");
    assert.ok(outcome);
    const causes = events.filter(event => event.reason === "request-cause");
    assert.deepEqual(causes.map(event => [event.code, event.correlationId]), Array.from({ length: rows }, () => [code, outcome.correlationId]));
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/u);
    assert.equal(/quillan|petra|123456789/iu.test(JSON.stringify(events)), false);
  });

  it("keeps the inner class and frames of a wrapped generic read under one correlation ID", async () => {
    const inner = new RangeError("quillan-petra-123456789");
    inner.stack = "RangeError: private record\n    at fold (/private/project/src/backend/runs/queries/run-detail.ts:57:3)";
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    vi.spyOn(h.projection, "runFold").mockImplementation(() => { throw new Error("wrapper", { cause: inner }); });
    assert.equal((await h.app.request(`/api/v1/runs/${UUID_4}`)).status, 500);
    const events = logs.debug().flatMap(record => record.payload.kind === "debug" ? [record.payload.event] : []);
    const outcome = events.find(event => event.reason === "operation-failed");
    assert.ok(outcome);
    const causes = events.filter(event => event.reason === "request-cause");
    assert.deepEqual(causes.map(event => [event.message, event.code, event.correlationId]),
      [["Error", "ROW_REFUSAL_UNDESCRIBED", outcome.correlationId], ["RangeError", "ROW_REFUSAL_UNDESCRIBED", outcome.correlationId]]);
    assert.equal(causes[1]?.stack, "RangeError\n    at src/backend/runs/queries/run-detail.ts:57:3");
    assert.equal(/quillan|petra|123456789/iu.test(JSON.stringify(events)), false);
  });

  it.each([
    { thrown: { code: "ERR_SQLITE_ERROR", errcode: 5 }, code: "sqlite-errcode-5" },
    { thrown: { code: "PRIVATE_RUNTIME_TOKEN" }, code: "INTERNAL_FAILURE" },
  ])("codes a failing command POST row as $code", async ({ thrown, code }) => {
    const h = await harness({ startPlans: real => ({ ...real,
      previewWarnings: () => { throw Object.assign(new Error("quillan-petra-123456789"), thrown); } }) });
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    const response = await h.app.request("/api/v1/rerun-warnings", { method: "POST", headers: OPERATOR_JSON_HEADERS, body: "{}" });
    assert.equal(response.status, 500);
    const events = logs.debug().flatMap(record => record.payload.kind === "debug" ? [record.payload.event] : []);
    assert.deepEqual(events.filter(event => event.reason === "request-cause").map(event => event.code), [code]);
    assert.equal(/quillan|petra|123456789|PRIVATE_/iu.test(JSON.stringify(events)), false);
  });

  it("answers a day read whose history snapshot moved with a retryable 503 and names the cause", async () => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    vi.spyOn(h.projection, "buildDashboardDayWire").mockImplementation(() => { throw new AuthoritySnapshotChangedError(); });
    const response = await h.app.request(`http://localhost/events/v1?topics=dashboard-day:${DAY}`, { headers: { host: "localhost" } });
    assert.equal(response.status, 503);
    assert.deepEqual(await json(response), { state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: ERROR_CATALOG.STORAGE_SNAPSHOT_CHANGED.text, retryable: true });
    const rows = logs.debug()
      .flatMap(record => record.payload.kind === "debug" && record.payload.event.reason === "request-cause" ? [record.payload.event] : []);
    assert.deepEqual(rows.map(row => [row.code, row.message, row.status]), [["STORAGE_SNAPSHOT_CHANGED", "AuthoritySnapshotChangedError", 503]]);
  });

  it("logs one preflight-timeout row naming the check that missed its budget", async () => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    vi.spyOn(h.projection, "runFold").mockImplementation(() => {
      throw new Error("prepare refused", { cause: new PreflightRunnerTimeoutError(PreflightCheckIdSchema.parse("authority.health"), 10_000) });
    });
    const response = await h.app.request(`/api/v1/runs/${UUID_4}`);
    assert.equal(response.status, 409);
    assert.equal((await json(response)).code, "PREFLIGHT_TIMEOUT");
    const rows = logs.debug()
      .flatMap(record => record.payload.kind === "debug" && record.payload.event.reason === "preflight-timeout" ? [record.payload.event] : []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.code, "PREFLIGHT_TIMEOUT");
    assert.equal(rows[0]?.status, 409);
    assert.match(rows[0]?.message ?? "", /authority\.health/u);
  });

  it("records a client disconnect as cancellation without claiming a delivered 500", async () => {
    const h = await harness();
    const logs = { debug: () => faultAuthoritySnapshot(h).debug };
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_4 }));
    const abort = new AbortController();
    vi.spyOn(h.projection, "runFold").mockImplementation(() => {
      const disconnected = new DashboardClientDisconnectedError("during response transfer");
      abort.abort(disconnected);
      throw new Error("aborted", { cause: disconnected });
    });
    await h.app.request(`/api/v1/runs/${UUID_4}`, { signal: abort.signal });
    const events = logs.debug()
      .flatMap(record => record.payload.kind === "debug" && record.payload.event.category === "http" ? [record.payload.event] : []);
    assert.deepEqual(events.filter(event => event.reason === "request-cause").map(event => [event.message, event.status]),
      [["Error", undefined], ["DashboardClientDisconnectedError", undefined]]);
    assert.deepEqual(events.filter(event => event.reason === "request-disconnected").map(event => [event.code, event.status]), [["INTERNAL_FAILURE", undefined]]);
    assert.equal(events.some(event => event.status !== undefined && event.status >= 500), false);
  });

  it("crosses one request-identity checkpoint on every registered route and refuses before effects", async () => {
    let checkpointCalls = 0;
    const h = await harness({
      requestIdentity: {
        identify: () => {
          checkpointCalls += 1;
          throw new RequestIdentityRefusedError("the request identity checkpoint refused this caller");
        },
      },
    });
    const beforeFault = faultAuthoritySnapshot(h);
    const materializePath = (path: string): string => path.replaceAll(/:[^/]+/gu, UUID_4);
    const routes = h.app.routes.filter((route) => route.method !== "ALL");

    assert.ok(routes.length > 0);
    for (const route of routes) {
      checkpointCalls = 0;
      const response = await h.app.request(materializePath(route.path), {
        method: route.method,
        ...(route.method === "GET" || route.method === "HEAD"
          ? {}
          : { headers: { "content-type": "application/json" }, body: "{}" }),
      });
      assert.equal(response.status, 403, `${route.method} ${route.path}`);
      assert.equal(checkpointCalls, 1, `${route.method} ${route.path}`);
      assert.equal((await json(response)).code, "REQUEST_IDENTITY_REFUSED");
    }

    checkpointCalls = 0;
    const unknownResponse = await h.app.request("/api/v1/not-registered");
    assert.equal(unknownResponse.status, 403);
    assert.equal(checkpointCalls, 1);
    assert.equal((await json(unknownResponse)).code, "REQUEST_IDENTITY_REFUSED");

    assertHttpFaultOnly(h, beforeFault, routes.length + 1);
    const artifactRoot = join(h.stateRoot, "artifacts");
    assert.deepEqual(existsSync(artifactRoot) ? readdirSync(artifactRoot) : [], []);
    const inspection = new DatabaseSync(join(h.stateRoot, "state.db"), { readOnly: true });
    try {
      const row = inspection.prepare("SELECT count(*) AS count FROM artifacts WHERE export_id IS NOT NULL").get();
      assert.equal(Reflect.get(row ?? {}, "count"), 0);
    } finally {
      inspection.close();
    }
  });


});

import { assertHttpFaultOnly, disposeHttpRouteHarness, faultAuthoritySnapshot, harness, json, OPERATOR_JSON_HEADERS } from "../../../../support/helpers/backend/http-route-harness.js";
afterEach(disposeHttpRouteHarness);
