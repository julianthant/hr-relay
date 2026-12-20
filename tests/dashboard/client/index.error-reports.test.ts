import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError, DashboardReportDeliveryError } from "../../../src/dashboard/client/errors.js";
import { readWithDeadline, SETTINGS_READ_DEADLINE_MS } from "../../../src/dashboard/client/read-deadline.js";
import { createSettingsRead } from "../../../src/dashboard/state/settings-read-model.js";
import { FIXTURE_EDITABLE_SETTINGS } from "../../support/fixtures/dashboard/fixture-settings.js";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready" };
const malformedSettings = (): Response => Response.json({ state: "PRIVATE_PAGE_TEXT" });

function untilAborted(signal: AbortSignal | null | undefined): Promise<Response> {
  assert.ok(signal);
  return new Promise<Response>((_resolve, reject) => {
    signal.addEventListener("abort", () => { reject(new DOMException("Request aborted", "AbortError")); }, { once: true });
  });
}

function settingsClient(settingsRead: (signal: AbortSignal | null | undefined, read: number) => Promise<Response>) {
  const reports: unknown[] = [];
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "settings",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/profile/state")) return Response.json(active);
      if (url.endsWith("/debug/errors")) {
        const body = init?.body;
        assert.ok(typeof body === "string");
        reports.push(JSON.parse(body));
        return Response.json({ state: "recorded" });
      }
      reads += 1;
      return settingsRead(init?.signal, reads);
    } });
  return { client, reports, reads: () => reads };
}

async function expectOneSchemaReport(reports: readonly unknown[]): Promise<void> {
  await vi.waitFor(() => assert.equal(reports.length, 1));
  expect(reports).toEqual([expect.objectContaining({ route: "client:editableSettings", surface: "settings", reason: "response-schema-invalid" })]);
  assert.equal(JSON.stringify(reports).includes("PRIVATE_"), false);
}

function interruptedCompletion(phase: string) {
  const started = Promise.withResolvers<void>();
  const setup = settingsClient(async signal => {
    assert.ok(signal);
    if (phase === "fetch") {
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const reason: unknown = signal.reason;
          reject(reason instanceof Error ? reason : new Error("Expected an error abort reason"));
        }, { once: true });
      });
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"state\":"));
        signal.addEventListener("abort", () => { controller.error(new DOMException("Body aborted", "AbortError")); }, { once: true });
      },
      pull() {
        started.resolve();
        return new Promise<void>(() => undefined);
      },
    }));
  });
  return { ...setup, started: started.promise };
}

describe("handled dashboard failure reports", () => {
  it.each(["fetch", "partial body"])("reports an unbounded completion deadline during %s exactly once", async phase => {
    const { client, reports, reads, started } = interruptedCompletion(phase);
    const attempt = crypto.randomUUID();
    const visit = new AbortController();
    const complete = vi.fn((signal: AbortSignal) => client.completeChatGptSignIn(attempt, signal));
    await client.readProfileSession();
    vi.useFakeTimers();
    try {
      const outerFailure = readWithDeadline(complete, "CHATGPT_AUTH_UNAVAILABLE", SETTINGS_READ_DEADLINE_MS, visit.signal)
        .catch((error: unknown) => error);
      const request = complete.mock.results[0];
      assert.ok(request?.type === "return");
      const requestFailure = request.value.catch((error: unknown) => error);
      await started;
      await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS);
      const deadline = await outerFailure;
      assert.ok(deadline instanceof DashboardClientError && deadline.code === "CHATGPT_AUTH_UNAVAILABLE");
      assert.equal(await requestFailure, deadline);
      assert.equal(visit.signal.aborted, false);
      assert.equal(reads(), 1);
      expect(reports).toEqual([expect.objectContaining({
        route: "/api/v1/settings", surface: "settings", code: "DASHBOARD_READ_FAILED", reason: "read-deadline",
      })]);
      assert.equal(JSON.stringify(reports).includes(attempt), false);
    } finally { vi.useRealTimers(); }
  });

  it.each(["fetch", "partial body"])("preserves manual completion cancellation during %s without reporting it", async phase => {
    const { client, reports, reads, started } = interruptedCompletion(phase);
    const visit = new AbortController();
    const reason = new Error("PRIVATE_CLOSE");
    await client.readProfileSession();
    const pending = client.completeChatGptSignIn(crypto.randomUUID(), visit.signal);
    await started;
    visit.abort(reason);
    await assert.rejects(pending, (error: unknown) => error instanceof DashboardClientError && error.cause === reason);
    assert.equal(reads(), 1);
    assert.deepEqual(reports, []);
  });

  it.each([
    ["server", "http", "operation-failed", "/api/v1/settings"],
    ["protocol", "protocol", "response-protocol-invalid", "client:dashboardDay"],
    ["parse", "http", "response-json-invalid", "/api/v1/settings"],
    ["network", "network", "network-failed", "/api/v1/settings"],
  ])("reports a settled unbounded %s failure once after late cancellation", async (failure, kind, reason, route) => {
    const visit = new AbortController();
    const cancel = (): void => { visit.abort(new Error("PRIVATE_CLOSE")); };
    const networkFailure = new TypeError("PRIVATE_NETWORK");
    const { dayOf } = createClientDayFixtures("2026-08-03", "d".repeat(64));
    const { client, reports, reads } = settingsClient(async () => {
      if (failure === "network") {
        queueMicrotask(cancel);
        throw networkFailure;
      }
      const response = failure === "protocol" ? Response.json(dayOf([], "pc:1"))
        : failure === "parse" ? new Response("PRIVATE_INVALID_JSON")
        : Response.json({ state: "error", code: "CHATGPT_AUTH_UNAVAILABLE", message: "PRIVATE_SERVER", retryable: false }, { status: 500 });
      const json = response.json.bind(response);
      vi.spyOn(response, "json").mockImplementation(() => json().finally(cancel));
      return response;
    });
    await client.readProfileSession();
    const pending = failure === "protocol" ? client.dashboardDay("2026-08-04", visit.signal)
      : client.completeChatGptSignIn(crypto.randomUUID(), visit.signal);
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof DashboardClientError && error.kind === kind);
      if (failure === "server") assert.equal(error.status, 500);
      if (failure === "parse") assert.equal(error.status, 200);
      if (failure === "network") assert.equal(error.cause, networkFailure);
      return true;
    });
    assert.equal(visit.signal.aborted, true);
    assert.equal(reads(), 1);
    expect(reports).toEqual([expect.objectContaining({ route, reason, surface: "settings" })]);
    assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_/u);
  });

  it("reports the stream topic kinds and HTTP status without reporting topic values", async () => {
    const reports: unknown[] = [];
    const run = "00000000-0000-4000-8000-000000000002", day = "2026-11-25";
    const client = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "queue",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/profile/state")) return Response.json(active);
        if (url.endsWith("/debug/errors")) {
          const body = init?.body;
          assert.ok(typeof body === "string");
          reports.push(JSON.parse(body));
          return Response.json({ state: "recorded" });
        }
        return Response.json({ state: "error", code: "PROJECTION_DEGRADED", message: "PRIVATE_STREAM_DATA", retryable: false }, { status: 500 });
      } });
    await client.readProfileSession();
    const stopped = Promise.withResolvers<unknown>();
    const subscription = client.subscribeDay({ day, run, onDay: () => assert.fail("unexpected day"),
      onState: state => { if (state.state === "stopped") stopped.resolve(state.error); } });
    try {
      assert.ok(await stopped.promise);
      expect(reports).toEqual([expect.objectContaining({ route: "/events/v1/dashboard-day/run", surface: "queue", status: 500,
        code: "PROJECTION_DEGRADED", reason: "operation-failed" })]);
      const submitted = JSON.stringify(reports);
      assert.doesNotMatch(submitted, /PRIVATE_STREAM_DATA/u);
      assert.equal(submitted.includes(run) || submitted.includes(day), false);
    } finally { subscription.close(); }
  });

  it.each(["http", "network", "refused", "schema", "workbook-schema", "settings-network", "preflight-http"])("reports %s with metadata and preserves the original settlement", async kind => {
    const reports: unknown[] = [];
    const requests: string[] = [];
    let activated = false;
    const client = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "settings",
      fetchImpl: async (url, init) => {
        requests.push(url);
        if (!activated && url.endsWith("/profile/state")) {
          activated = true;
          return Response.json(active);
        }
        if (url.endsWith("/debug/errors")) {
          const body = init?.body;
          assert.ok(typeof body === "string");
          reports.push(JSON.parse(body));
          return Response.json({ state: "recorded" });
        }
        if (kind === "network" || kind === "settings-network") throw new Error("PRIVATE_NAME PRIVATE_EID PRIVATE_CREDENTIAL");
        if (kind === "schema" || kind === "workbook-schema") return Response.json({ state: "PRIVATE_PAGE_TEXT" });
        if (kind === "refused") return Response.json({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" });
        return Response.json({ state: "error", code: "PROFILE_SESSION_STALE", message: "PRIVATE_NAME", retryable: false }, { status: 503 });
      } });
    await client.readProfileSession();
    const operation = kind === "http" || kind === "settings-network" ? client.editableSettings()
      : kind === "preflight-http" ? client.readPreflight() : kind === "workbook-schema" ? client.workbookCatalog() : client.readProfileSession();
    if (kind === "refused") assert.deepEqual(await operation, { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" });
    else await assert.rejects(operation);
    await vi.waitFor(() => assert.equal(reports.length, 1));
    const serialized = JSON.stringify(reports);
    assert.equal(serialized.includes("PRIVATE_"), false);
    assert.match(serialized, /settings/u);
    if (kind === "schema") assert.match(serialized, /client:readProfileSession/u);
    if (kind === "workbook-schema") assert.match(serialized, /client:workbookCatalog/u);
    if (kind === "schema" || kind === "workbook-schema") assert.match(serialized, /"reason":"response-schema-invalid"/u);
    assert.equal(requests.filter(url => url.endsWith("/debug/errors")).length, 1);
    assert.equal(Object.isFrozen(client), true);
  });
  it.each(["before-response", "reading-body"])("does not report a settings read cancelled %s and still reports the next malformed read once", async phase => {
    const reading = Promise.withResolvers<void>();
    const partialBody = (): Response => new Response(new ReadableStream<Uint8Array>({
      start: controller => { controller.enqueue(new TextEncoder().encode("{\"state\":")); },
      pull: () => {
        reading.resolve();
        return new Promise<void>(() => undefined);
      },
    }));
    const { client, reports, reads } = settingsClient(async (signal, read) => {
      if (read > 1) return malformedSettings();
      if (phase === "reading-body") return partialBody();
      reading.resolve();
      return untilAborted(signal);
    });
    await client.readProfileSession();
    const cancelled = new AbortController();
    const operation = client.editableSettings({ signal: cancelled.signal });
    await reading.promise;
    cancelled.abort();
    await assert.rejects(operation, { code: "SETTINGS_READ_UNAVAILABLE" });
    assert.equal(reports.length, 0);
    await assert.rejects(client.editableSettings({ signal: new AbortController().signal }), { code: "SETTINGS_READ_UNAVAILABLE" });
    await expectOneSchemaReport(reports);
    assert.equal(reads(), 2);
  });
  it.each(["json", "stream"])("reports a Settings %s failure once with a live caller", async phase => {
    const { client, reports } = settingsClient(async () => phase === "json" ? new Response("PRIVATE_INVALID_JSON")
      : new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new TypeError("PRIVATE_STREAM")); } })));
    await client.readProfileSession();
    await assert.rejects(client.editableSettings({ signal: new AbortController().signal }), { code: "SETTINGS_READ_UNAVAILABLE" });
    expect(reports).toEqual([expect.objectContaining({
      route: "/api/v1/settings", reason: phase === "json" ? "response-json-invalid" : "network-failed",
    })]);
    assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_/u);
  });
  it.each(["json", "fetch", "stream"])("reports a settled Settings %s failure once when the same caller closes", async phase => {
    const visit = new AbortController();
    const remove = visit.signal.removeEventListener.bind(visit.signal);
    vi.spyOn(visit.signal, "removeEventListener").mockImplementation((...args) => {
      remove(...args);
      queueMicrotask(() => visit.abort(new Error("PRIVATE_CLOSE")));
    });
    const failure = new TypeError("PRIVATE_FAILURE");
    const { client, reports, reads } = settingsClient(async () => {
      if (phase === "fetch") throw failure;
      if (phase === "stream") return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(failure); } }));
      return new Response("PRIVATE_INVALID_JSON");
    });
    await client.readProfileSession();
    await assert.rejects(client.editableSettings({ signal: visit.signal }), (error: unknown) => {
      assert.ok(error instanceof DashboardClientError && error.code === "SETTINGS_READ_UNAVAILABLE");
      assert.ok(error.cause instanceof DashboardClientError);
      if (phase === "json") assert.equal(error.cause.status, 200);
      else assert.equal(error.cause.cause, failure);
      return true;
    });
    assert.equal(visit.signal.aborted, true);
    assert.equal(reads(), 1);
    expect(reports).toEqual([expect.objectContaining({
      route: "/api/v1/settings", surface: "settings", code: "DASHBOARD_READ_FAILED",
      reason: phase === "json" ? "response-json-invalid" : "network-failed",
    })]);
    assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_/u);
  });
  it("reports the outer editable settings deadline once and recovers on a new read", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<Response>();
    const { client, reports, reads } = settingsClient(async (signal, read) => {
      if (read > 1) return Response.json(FIXTURE_EDITABLE_SETTINGS);
      assert.ok(signal);
      started.resolve(signal);
      return late.promise;
    });
    await client.readProfileSession();
    const read = vi.fn((signal: AbortSignal) => client.editableSettings({ signal }));
    const resource = createSettingsRead<Awaited<ReturnType<typeof read>>>();
    vi.useFakeTimers();
    try {
      const visit = new AbortController();
      const pending = resource.read(read, "SETTINGS_INITIAL_READ_UNAVAILABLE", undefined, visit.signal);
      const failed = pending.catch((error: unknown) => error);
      const transportSignal = await started.promise;
      await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS);
      const deadline = await failed;
      assert.ok(deadline instanceof Error);
      assert.equal(transportSignal.reason, deadline);
      const attempt = read.mock.results[0];
      assert.ok(attempt?.type === "return");
      await assert.rejects(attempt.value, (error: unknown) => error instanceof Error && error.cause === deadline);
      assert.equal(visit.signal.aborted, false);
      assert.deepEqual(resource.snapshot(), { state: "failed", value: undefined, error: deadline });
      expect(reports).toEqual([expect.objectContaining({
        route: "/api/v1/settings", surface: "settings", code: "DASHBOARD_READ_FAILED", reason: "read-deadline",
      })]);
      const recovered = await resource.read(read, "SETTINGS_INITIAL_READ_UNAVAILABLE", undefined, visit.signal);
      late.resolve(malformedSettings());
      await vi.advanceTimersByTimeAsync(0);
      assert.deepEqual(resource.snapshot(), { state: "loaded", value: recovered });
      assert.equal(reads(), 2);
      assert.equal(reports.length, 1);
      assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_/u);
    } finally { vi.useRealTimers(); }
  });
  it("reports a malformed settings read that races a cancelled one exactly once", async () => {
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { client, reports, reads } = settingsClient(async (signal, read) => {
      if (read === 1) return untilAborted(signal);
      opened.resolve();
      await release.promise;
      return malformedSettings();
    });
    await client.readProfileSession();
    const cancelled = new AbortController();
    const first = client.editableSettings({ signal: cancelled.signal });
    const second = client.editableSettings({ signal: new AbortController().signal });
    await opened.promise;
    cancelled.abort();
    await assert.rejects(first, { code: "SETTINGS_READ_UNAVAILABLE" });
    assert.equal(reports.length, 0);
    release.resolve();
    await assert.rejects(second, { code: "SETTINGS_READ_UNAVAILABLE" });
    await expectOneSchemaReport(reports);
    assert.equal(reads(), 2);
  });
  it("reports a complete malformed settings response read with a live signal once", async () => {
    const { client, reports } = settingsClient(async () => malformedSettings());
    await client.readProfileSession();
    await assert.rejects(client.editableSettings({ signal: new AbortController().signal }), { code: "SETTINGS_READ_UNAVAILABLE" });
    await expectOneSchemaReport(reports);
  });
  it("surfaces report delivery failure once without recursively reporting it", async () => {
    const surfaced: Error[] = [];
    vi.stubGlobal("window", { reportError: (error: Error) => { surfaced.push(error); } });
    const requests: string[] = [];
    try {
      const client = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "settings",
        fetchImpl: async url => {
          requests.push(url);
          if (requests.length === 1) return Response.json(active);
          throw new Error("PRIVATE_CREDENTIAL");
        } });
      await client.readProfileSession();
      await assert.rejects(client.readProfileSession());
      await vi.waitFor(() => assert.equal(surfaced.length, 1));
      assert.ok(surfaced[0] instanceof DashboardReportDeliveryError);
      assert.equal(surfaced[0].code, "DASHBOARD_ERROR_REPORT_UNAVAILABLE");
      assert.equal(surfaced[0].message, "Dashboard error report was not recorded");
      assert.equal(requests.length, 3);
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(["initial", "signed-out", "erase", "stale"])("does not send authenticated reports while %s", async phase => {
    const requests: string[] = [];
    let state: unknown = phase === "initial" ? { state: "signed-out" } : active;
    const client = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "app", fetchImpl: async url => {
      requests.push(url);
      if (url.endsWith("/profile/state") || url.endsWith("/profile/delete-account")) return Response.json(state);
      return Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 });
    } });
    await client.readProfileSession();
    if (phase === "signed-out") {
      state = { state: "signed-out" };
      await client.readProfileSession();
    }
    if (phase === "erase") {
      state = { state: "signed-out" };
      await client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
    }
    await assert.rejects(client.editableSettings());
    await client.reportError({ reportId: crypto.randomUUID(), clientId: crypto.randomUUID(), release: "dashboard",
      route: "/", surface: "app", code: "DASHBOARD_UNHANDLED_ERROR", message: "Synthetic page failure" });
    assert.equal(requests.some(url => url.endsWith("/debug/errors")), false);
  });
});
