import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { createDashboardClient,DashboardClientError } from "../../../src/dashboard/client/index.js";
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

describe("typed queries and error normalization", () => {
  it("sends command mutations with the exact transport Origin and JSON media type", async () => {
    let sentHeaders: Headers | undefined;
    const commandId = "9e8d7c6b-5a49-4382-9170-2f3e4d5c6b76";
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: (_url, init) => {
        sentHeaders = new Headers(init?.headers);
        return Promise.resolve(jsonResponse(200, {
          state: "applied",
          commandId,
          affectedTargets: [{ family: "run", runId: RUN_ID }],
        }));
      },
    });

    await client.executeCommand({
      commandId,
      requestedAt: "2026-08-28T12:00:00.000Z",
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: "cancel",
      target: { runId: RUN_ID, expectedVersion: 1 },
    });

    assert.equal(sentHeaders?.get("origin"), "http://127.0.0.1:3938");
    assert.equal(sentHeaders?.get("content-type"), "application/json");
  });

  it("attaches the transport Origin to every guarded mutation door and to no GET", async () => {
    const sent: { path: string; method: string; origin: string | null; contentType: string | null }[] = [];
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: (url, init) => {
        const headers = new Headers(init?.headers);
        sent.push({
          path: new URL(url).pathname,
          method: init?.method ?? "GET",
          origin: headers.get("origin"),
          contentType: headers.get("content-type"),
        });
        return Promise.resolve(jsonResponse(500, { state: "error", code: "FIXTURE", message: "fixture", retryable: false }));
      },
    });

    await assert.rejects(client.submitStartPlan({ workflowId: "x", submissions: [{}], dryRun: true, browserMode: "headless", captureBrowserScreenshots: false }));
    await assert.rejects(client.uploadOcrSource({ fileName: "scan.pdf", bytes: new Uint8Array([1, 2, 3]) }));
    await assert.rejects(client.exportXlsx({ requestVersion:3, selection: { kind: "activity", from: "2026-08-01", to: "2026-08-28", snapshotToken:"as1.test.token" } }));
    await assert.rejects(client.bootstrap());

    assert.deepEqual(sent, [
      { path: "/api/v1/start-plans", method: "POST", origin: "http://127.0.0.1:3938", contentType: "application/json" },
      { path: "/api/v1/ocr/files", method: "POST", origin: "http://127.0.0.1:3938", contentType: "application/pdf" },
      { path: "/api/v1/exports/xlsx", method: "POST", origin: "http://127.0.0.1:3938", contentType: "application/json" },
      { path: "/api/v1/bootstrap", method: "GET", origin: null, contentType: null },
    ]);
  });

  it.each([
    [403, "OPERATOR_MUTATION_ORIGIN_REFUSED"],
    [415, "OPERATOR_MUTATION_MEDIA_TYPE_REFUSED"],
  ] as const)("surfaces an operator-ingress %i command refusal as an HTTP error", async (status, code) => {
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: () => Promise.resolve(jsonResponse(status, {
        state: "error",
        code,
        message: "the command request was refused before command parsing",
        retryable: false,
      })),
    });

    await assert.rejects(
      client.executeCommand({
        commandId: "8d7c6b5a-4938-4271-806f-1e2d3c4b5a69",
        requestedAt: "2026-08-28T12:00:00.000Z",
        requestedBy: "local-operator",
        source: "dashboard",
        family: "run",
        type: "cancel",
        target: { runId: RUN_ID, expectedVersion: 1 },
      }),
      (error: unknown) => error instanceof DashboardClientError
        && error.kind === "http"
        && error.status === status
        && error.code === code,
    );
  });

  it("parses only the command route's declared non-success result statuses", async () => {
    const commandId = "7c6b5a49-3827-4160-9f1e-2d3c4b5a6978";
    let call = 0;
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: () => {
        call += 1;
        return Promise.resolve(call === 1
          ? jsonResponse(409, {
            state: "conflict",
            commandId,
            currentVersion: 2,
            message: "the run revision advanced",
          })
          : jsonResponse(422, {
            state: "refused",
            code: "schema-mismatch",
            message: "the bulk envelope is invalid",
          }));
      },
    });

    const conflict = await client.executeCommand({
      commandId,
      requestedAt: "2026-08-28T12:00:00.000Z",
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: "cancel",
      target: { runId: RUN_ID, expectedVersion: 1 },
    });
    assert.equal(conflict.state, "conflict");

    const refused = await client.executeBulkCommand({
      commandId: "6b5a4938-2716-405f-8e2d-3c4b5a697887",
      bulkCommandId: "6b5a4938-2716-405f-8e2d-3c4b5a697887",
      requestedAt: "2026-08-28T12:00:00.000Z",
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: "cancel",
      targets: [{ runId: RUN_ID, expectedVersion: 1 }],
      mode: "best-effort",
    });
    assert.equal(refused.state, "refused");
  });

  it("keeps bulk 409 as an HTTP error even with a valid bulk result body", async () => {
    let status = 200;
    const body = { state: "refused", code: "schema-mismatch", message: "the bulk envelope is invalid" };
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: () => Promise.resolve(jsonResponse(status, body)),
    });
    const request = {
      commandId: "6b5a4938-2716-405f-8e2d-3c4b5a697887",
      bulkCommandId: "6b5a4938-2716-405f-8e2d-3c4b5a697887",
      requestedAt: "2026-08-28T12:00:00.000Z",
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: "cancel",
      targets: [{ runId: RUN_ID, expectedVersion: 1 }],
      mode: "best-effort",
    };
    assert.deepEqual(await client.executeBulkCommand(request), body);

    status = 409;

    await assert.rejects(
      client.executeBulkCommand(request),
      (error: unknown) => error instanceof DashboardClientError
        && error.kind === "http" && error.status === 409,
    );
  });

  it.each([409, 422])("keeps non-command %i as an HTTP error even with a valid query body", async (refusalStatus) => {
    let status = 200;
    const body = dayOf([surfaceOf(1)]);
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: () => Promise.resolve(jsonResponse(status, body)),
    });
    assert.deepEqual(await client.dashboardDay(DAY), body);

    status = refusalStatus;

    await assert.rejects(
      client.dashboardDay(DAY),
      (error: unknown) => error instanceof DashboardClientError
        && error.kind === "http" && error.status === refusalStatus,
    );
  });

  it("keeps undeclared command 500 as an HTTP error even with a valid command result body", async () => {
    let status = 200;
    const commandId = "7c6b5a49-3827-4160-9f1e-2d3c4b5a6978";
    const body = { state: "applied", commandId, affectedTargets: [{ family: "run", runId: RUN_ID }] };
    const client = createDashboardClient({
      baseUrl: "http://127.0.0.1:3938",
      fetchImpl: () => Promise.resolve(jsonResponse(status, body)),
    });
    const request = {
      commandId,
      requestedAt: "2026-08-28T12:00:00.000Z",
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: "cancel",
      target: { runId: RUN_ID, expectedVersion: 1 },
    };
    assert.deepEqual(await client.executeCommand(request), body);

    status = 500;

    await assert.rejects(
      client.executeCommand(request),
      (error: unknown) => error instanceof DashboardClientError
        && error.kind === "http" && error.status === 500,
    );
  });
});

describe("command response identity", () => {
  it.each(["commandId", "affectedTargets"])("refuses a valid single reply with wrong %s", async field => {
    const commandId = "11111111-1111-4111-8111-111111111111";
    const reply = { state: "applied", commandId: field === "commandId" ? "22222222-2222-4222-8222-222222222222" : commandId,
      affectedTargets: [{ family: "run", runId: field === "affectedTargets" ? "33333333-3333-4333-8333-333333333333" : RUN_ID }] };
    const client = createDashboardClient({ baseUrl: "http://bff.test", fetchImpl: async () => Response.json(reply) });
    await assert.rejects(client.executeCommand({ commandId, requestedAt: "2026-08-03T12:00:00.000Z", requestedBy: "local-operator",
      source: "dashboard", family: "run", type: "bump", target: { runId: RUN_ID, expectedVersion: 1 } }),
      (error: unknown) => error instanceof DashboardClientError && error.code === "COMMAND_RESULT_IDENTITY_MISMATCH"
        && error.kind === "protocol" && JSON.stringify(error.cause) === JSON.stringify(reply));
  });
});
