import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { describe, it } from "vitest";
import { startDashboardHttpServer, type DashboardHttpListener } from "../../../../src/backend/transports/http/http-server.js";
import type { ActorId } from "../../../../src/rules/identity/ids.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";
import { fillDiagnosticBudget } from "../../../support/helpers/backend/full-diagnostic-budget.js";
import { TimelineDiagnosticBudgetError } from "../../../../src/models/events/timeline.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

function contains(error: unknown, expected: unknown): boolean {
  return error === expected || error instanceof AggregateError && error.errors.some((value: unknown) => contains(value, expected));
}

it("closes a selected mount after a slow successful response at diagnostic capacity", async () => {
  const f = await foundationFixture();
  try {
    const timeline = f.db.authority.timelineEvents;
    fillDiagnosticBudget(DatabaseSync, f.path, timeline, f.clock);
    const before = timeline.highWaterMark();
    const writer = createDebugEventWriter({ repository: timeline, clock: f.clock, build: "test" });
    const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
    app.get("/slow", c => { f.clock.advanceMonotonic(501); return c.text("ok"); });
    const server = await startDashboardHttpServer({ app, port: 0 });
    let attempts = 0;
    let finished = false;
    try {
      const mount = server.mount(app, () => true, { clock: f.clock, onResponseFinished: () => { finished = true; },
        debugEvents: { emit(input) {
          attempts++;
          writer.emit(input);
        } } });
      const response = await fetch(`http://127.0.0.1:${server.port}/slow`);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "ok");
      await mount.close();
      assert.equal(finished, true);
      assert.equal(attempts, 1);
      assert.equal(timeline.highWaterMark(), before);
    } finally { await server.close(); }
  } finally { await f.dispose(); }
});

it.each([
  { status: 200 as const, failure: new Error("timing writer unavailable") },
  { status: 503 as const, failure: new TimelineDiagnosticBudgetError() },
])("retains the timing write failure for a mounted HTTP $status", async ({ status, failure }) => {
  const clock = manualClock(new Date("2026-01-01T00:00:00Z"));
  const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
  app.get("/slow", c => { clock.advanceMonotonic(501); return c.text("complete", status); });
  const server = await startDashboardHttpServer({ app, port: 0 });
  try {
    const mount = server.mount(app, () => true, { clock, debugEvents: { emit() { throw failure; } } });
    const response = await fetch(`http://127.0.0.1:${server.port}/slow`);
    assert.equal(response.status, status);
    assert.equal(await response.text(), "complete");
    await assert.rejects(mount.close(), error => contains(error, failure));
  } finally { await assert.rejects(server.close(), error => contains(error, failure)); }
});

it.each([false, true])("reports listener cleanup on shutdown after a client disconnect (cancellation fails %s)", async fails => {
  const failure = new Error("fixture listener stream cancellation failed");
  const observed = Promise.withResolvers<Error>();
  const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
  app.get("/events", () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1])); },
    cancel() { if (fails) throw failure; },
  }), { headers: { "content-type": "text/event-stream" } }));
  const server = await startDashboardHttpServer({ app, port: 0, onTransferError: observed.resolve });
  const received = Promise.withResolvers<void>();
  const client = request(`http://127.0.0.1:${server.port}/events`, incoming => {
    incoming.on("error", received.reject);
    incoming.once("data", () => {
      received.resolve();
      incoming.destroy();
    });
  });
  client.on("error", received.reject);
  let closing = false;
  try {
    client.end();
    await received.promise;
    const diagnostic = await observed.promise;
    closing = true;
    if (fails) {
      await assert.rejects(server.close(), error => error === diagnostic && contains(error, failure));
    } else {
      assert.match(diagnostic.message, /^dashboard response closed/u);
      await server.close();
    }
  } finally {
    client.destroy();
    if (!closing) await server.close();
  }
});

for (const observer of ["absent", "records", "throws"] as const) for (const fails of [false, true]) it(`settles a disconnect-first mounted tab (observer ${observer}, cancellation fails ${fails}) before deciding custody`, async () => {
  const cancelled = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), first = Promise.withResolvers<void>();
  const primary = new Error("fixture owned stream cancellation failed"), observerFailure = new Error("fixture transfer observer failed"), diagnostics: Error[] = [];
  const base = new Hono<{ Variables: { requestActorId: ActorId } }>(); base.get("/health", c => c.body(null, 204));
  const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
  app.get("/tab", () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1])); },
    async cancel() { cancelled.resolve(); await release.promise; if (fails) throw primary; },
  }), { headers: { "content-type": "text/event-stream" } }));
  const server = await startDashboardHttpServer({ app: base, port: 0, ...(observer !== "absent" ? { onTransferError: (error: Error) => { diagnostics.push(error); if (observer === "throws") throw observerFailure; } } : {}) });
  const mount = server.mount(app, value => new URL(value.url).pathname === "/tab");
  const response = Promise.withResolvers<IncomingMessage>();
  const client = request(`http://127.0.0.1:${server.port}/tab`, response.resolve);
  const clientErrors: Error[] = []; client.on("error", error => { clientErrors.push(error); response.reject(error); }); client.end();
  let closed = false;
  let cleanup: Promise<unknown> | undefined;
  try {
    const incoming = await response.promise;
    incoming.on("error", error => clientErrors.push(error)); incoming.once("data", () => { incoming.pause(); first.resolve(); });
    await first.promise; incoming.destroy(); await cancelled.promise;
    let terminal = false;
    const closing = mount.close();
    const outcome = closing.then(() => { terminal = true; return undefined; }, (error: unknown) => { terminal = true; return error; });
    cleanup = outcome;
    await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(terminal, false);
    release.resolve(); const result = await outcome;
    if (fails || observer === "throws") {
      const expected = fails ? primary : observerFailure;
      assert.ok(contains(result, expected), "original unclosed-resource failure must survive");
      if (observer === "throws") assert.ok(contains(result, observerFailure));
      assert.equal(mount.close(), closing);
      await assert.rejects(server.close(), error => contains(error, expected)); closed = true;
    } else {
      assert.equal(result, undefined, "fulfilled body cancellation proves closure despite the earlier client disconnect");
      const health = await fetch(`http://127.0.0.1:${server.port}/health`); assert.equal(health.status, 204); await health.arrayBuffer();
      await server.close(); closed = true;
    }
    if (observer !== "absent") {
      assert.equal(diagnostics.length, 1);
      if (fails) assert.ok(contains(diagnostics[0], primary));
      else assert.match(diagnostics[0]?.message ?? "", /^dashboard response closed/u);
    }
  } finally {
    release.resolve(); client.destroy();
    await cleanup;
    if (!closed) {
      if (fails || observer === "throws") await assert.rejects(server.close(), error => contains(error, fails ? primary : observerFailure));
      else await server.close();
    }
  }
});

describe("selected dashboard transport mounts", () => {
  it("drains only its real mounted stream while the public transition response stays live", async () => {
    const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const selected = new Hono<{ Variables: { requestActorId: ActorId } }>();
    let cancelled = 0;
    selected.get("/active/events", () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: ready\n\n")); },
      cancel() { cancelled++; },
    }), { headers: { "content-type": "text/event-stream" } }));
    let mount: ReturnType<DashboardHttpListener["mount"]> | undefined;
    app.post("/public/logout", async c => { assert.ok(mount); await mount.close(); return c.json({ state: "detached" }); });
    app.get("/", c => c.text("public login"));
    const server = await startDashboardHttpServer({ app, port: 0 });
    try {
      mount = server.mount(selected, request => new URL(request.url).pathname.startsWith("/active/"));
      const response = await fetch(`http://127.0.0.1:${String(server.port)}/active/events`);
      const reader = response.body?.getReader(); assert.ok(reader);
      assert.equal((await reader.read()).done, false);
      const logout = await fetch(`http://127.0.0.1:${String(server.port)}/public/logout`, { method: "POST" });
      assert.deepEqual(await logout.json(), { state: "detached" });
      assert.equal(cancelled, 1);
      assert.equal((await fetch(`http://127.0.0.1:${String(server.port)}/active/events`)).status, 404);
      assert.equal(await (await fetch(`http://127.0.0.1:${String(server.port)}/`)).text(), "public login");
      const replacement = server.mount(selected, request => new URL(request.url).pathname.startsWith("/active/"));
      await mount.close();
      await replacement.close();
    } finally { await server.close(); }
  });

  it("waits for an admitted request task after abort and fences new requests synchronously", async () => {
    const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const selected = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    selected.post("/active/body", async c => {
      c.req.raw.signal.addEventListener("abort", () => { aborted.resolve(); }, { once: true });
      entered.resolve(); await release.promise; return c.text("finished");
    });
    const server = await startDashboardHttpServer({ app, port: 0 });
    const mount = server.mount(selected, request => new URL(request.url).pathname.startsWith("/active/"));
    const request = fetch(`http://127.0.0.1:${String(server.port)}/active/body`, { method: "POST", body: "held" });
    const requestOutcome = request.catch(() => undefined);
    let cleanup: Promise<unknown> | undefined;
    try {
      await entered.promise;
      let closed = false;
      const closing = mount.close().then(() => { closed = true; });
      cleanup = Promise.allSettled([closing]);
      await aborted.promise;
      assert.equal(closed, false);
      assert.equal((await fetch(`http://127.0.0.1:${String(server.port)}/active/body`)).status, 404);
      release.resolve(); await closing; await requestOutcome;
    } finally { release.resolve(); await cleanup; await requestOutcome; await server.close(); }
  });

  it("drains the actual unfinished upload body before releasing its mounted owner", async () => {
    const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const selected = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const entered = Promise.withResolvers<void>(), bodyClosed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let requestAborted = false;
    selected.post("/active/upload", async c => {
      const body = c.req.raw.body; assert.ok(body);
      const reader = body.getReader();
      try {
        assert.equal((await reader.read()).done, false);
        entered.resolve();
        try { await reader.read(); } catch (error) {
          if (!c.req.raw.signal.aborted) throw error;
        }
        requestAborted = c.req.raw.signal.aborted;
      } finally { reader.releaseLock(); bodyClosed.resolve(); }
      await release.promise;
      return new Response(null, { status: 204 });
    });
    const server = await startDashboardHttpServer({ app, port: 0 });
    const mount = server.mount(selected, incoming => new URL(incoming.url).pathname.startsWith("/active/"));
    const clientClosed = Promise.withResolvers<void>();
    const client = request({ hostname: "127.0.0.1", port: server.port, method: "POST", path: "/active/upload" });
    const clientErrors: Error[] = [];
    client.on("error", error => { clientErrors.push(error); });
    client.once("close", clientClosed.resolve);
    client.write("owned partial upload");
    let cleanup: Promise<unknown> | undefined;
    try {
      await entered.promise;
      let closed = false;
      const closing = mount.close().then(() => { closed = true; });
      cleanup = Promise.allSettled([closing]);
      await bodyClosed.promise;
      assert.equal(requestAborted, true);
      assert.equal(closed, false);
      release.resolve(); await closing; await clientClosed.promise;
      assert.ok(clientErrors.every(error => "code" in error && error.code === "ECONNRESET"));
    } finally { release.resolve(); client.destroy(); await cleanup; await server.close(); }
  });

  it("retains a throwing stream cancellation as unproved mount custody", async () => {
    const app = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const selected = new Hono<{ Variables: { requestActorId: ActorId } }>();
    const primary = new Error("fixture cancellation failed");
    selected.get("/active/events", () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); }, cancel() { throw primary; },
    })));
    const server = await startDashboardHttpServer({ app, port: 0, onTransferError: () => undefined });
    const mount = server.mount(selected, request => new URL(request.url).pathname.startsWith("/active/"));
    try {
      const response = await fetch(`http://127.0.0.1:${String(server.port)}/active/events`);
      const reader = response.body?.getReader(); assert.ok(reader); await reader.read();
      await assert.rejects(mount.close(), error => error instanceof AggregateError && error.errors.includes(primary));
      assert.throws(() => server.mount(selected, () => true), /mount unavailable/u);
      await assert.rejects(mount.close(), /mount closure is unproved/u);
    } finally { await assert.rejects(server.close(), error => error === primary || error instanceof AggregateError); }
  });
});
