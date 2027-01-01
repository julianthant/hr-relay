// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { createDashboardClient, DashboardClientError } from "../../../src/dashboard/client/index.js";
import { useApplicationLifecycle } from "../../../src/dashboard/state/application-lifecycle-model.js";
import { ApplicationLifecycleSchema } from "../../../src/models/dashboard/application-lifecycle.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("discards late lifecycle reads after the authority changes", async () => {
  const replies = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  let reads = 0, authority = {};
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: () => replies[reads++].promise });
  let result: ReturnType<typeof useApplicationLifecycle> | undefined;
  function Probe() { result = useApplicationLifecycle(client, authority); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    authority = {};
    await act(async () => root.render(createElement(Probe)));
    const response = (generation: number) => Response.json({ runtimeGeneration: generation, state: "ready", pause: "running", targets: [], update: "installer-unavailable" });
    await act(async () => { replies[1].resolve(response(2)); });
    assert.equal(result?.resource.state, "loaded");
    await act(async () => { replies[0].resolve(response(1)); });
    assert.equal(result?.resource.state === "loaded" && result.resource.value.runtimeGeneration, 2);
  } finally { await act(async () => root.unmount()); }
});

it("exposes read failure until the operator refreshes, without retaining old authority", async () => {
  let fail = true;
  const transport = createDashboardClient({ baseUrl: "http://fixture.test" });
  const client = { ...transport, async applicationLifecycle() {
    if (fail) throw new DashboardClientError({ kind: "http", status: 503, code: "DASHBOARD_READ_FAILED", message: "fixture failure" });
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: 2, state: "ready", pause: "running", targets: [], update: "installer-unavailable" });
  } };
  const authority = {};
  let result: ReturnType<typeof useApplicationLifecycle> | undefined;
  function Probe() { result = useApplicationLifecycle(client, authority); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(result?.resource.state, "failed");
    fail = false;
    await act(async () => result?.refresh());
    assert.equal(result?.resource.state, "loaded");
  } finally { await act(async () => root.unmount()); }
});

it("re-renders only when the polled lifecycle answer changes", async () => {
  vi.useFakeTimers();
  let pause: "pause-pending" | "paused" = "pause-pending", failing = false;
  const transport = createDashboardClient({ baseUrl: "http://fixture.test" });
  const client = { ...transport, async applicationLifecycle() {
    if (failing) throw new DashboardClientError({ kind: "http", status: 503, code: "DASHBOARD_READ_FAILED", message: "fixture failure" });
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: 2, state: "ready", pause, targets: [], update: "installer-unavailable" });
  } };
  const authority = {};
  let result: ReturnType<typeof useApplicationLifecycle> | undefined, renders = 0;
  function Probe() { renders++; result = useApplicationLifecycle(client, authority); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(result?.resource.state, "loaded");
    const settled = renders;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    assert.equal(renders, settled);
    pause = "paused";
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(result?.resource.state === "loaded" && result.resource.value.pause, "paused");
    assert.equal(renders, settled + 1);
    failing = true;
    await act(async () => result?.refresh());
    assert.equal(result?.resource.state, "failed");
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});

it("stops polling when idle, polls while a change is pending and re-reads when the tab shows again", async () => {
  vi.useFakeTimers();
  let reads = 0, pause: "running" | "pause-pending" | "paused" = "running";
  const transport = createDashboardClient({ baseUrl: "http://fixture.test" });
  const client = { ...transport, async applicationLifecycle() {
    reads++;
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: 2, state: "ready", pause, targets: [], update: "installer-unavailable" });
  } };
  const authority = {};
  let result: ReturnType<typeof useApplicationLifecycle> | undefined;
  function Probe() { result = useApplicationLifecycle(client, authority); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    assert.equal(reads, 1);
    pause = "pause-pending";
    await act(async () => result?.refresh());
    const pending = reads;
    pause = "paused";
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(reads, pending + 1);
    assert.equal(result?.resource.state === "loaded" && result.resource.value.pause, "paused");
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    assert.equal(reads, pending + 1);
    pause = "running";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(reads, pending + 2);
    assert.equal(result?.resource.state === "loaded" && result.resource.value.pause, "running");
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});

it("keeps polling while a run is paused so row Resume follows retry availability without a reload", async () => {
  vi.useFakeTimers();
  let reads = 0, resumeUnavailable = false;
  const transport = createDashboardClient({ baseUrl: "http://fixture.test" });
  const client = { ...transport, async applicationLifecycle() {
    reads++;
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: 2, state: "ready", pause: "paused", update: "installer-unavailable",
      targets: [{ runId: "00000000-0000-4000-8000-000000000099", expectedVersion: 3, resumeUnavailable,
        pause: { origin: "operator", state: "paused", commandId: crypto.randomUUID(), requestedAt: "2026-12-06T10:00:00.000Z", pausedAt: "2026-12-06T10:00:01.000Z" } }] });
  } };
  const authority = {};
  let result: ReturnType<typeof useApplicationLifecycle> | undefined;
  const held = () => result?.resource.state === "loaded" && result.resource.value.targets[0]?.resumeUnavailable === true;
  function Probe() { result = useApplicationLifecycle(client, authority); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(held(), false);
    resumeUnavailable = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(held(), true);
    resumeUnavailable = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(held(), false);
    assert.ok(reads >= 3);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});

it("pauses its reads while the window is hidden and shows an update that finished meanwhile at once on return", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  const visible = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  let reads = 0;
  let update: "pending" | "installer-unavailable" = "pending";
  const transport = createDashboardClient({ baseUrl: "http://fixture.test" });
  const client = { ...transport, async applicationLifecycle() {
    reads++;
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: 2, state: "ready", pause: "running", targets: [], update });
  } };
  const authority = {};
  let result: ReturnType<typeof useApplicationLifecycle> | undefined;
  function Probe() {
    result = useApplicationLifecycle(client, authority);
    return null;
  }
  const shown = () => result?.resource.state === "loaded" && result.resource.value.update;
  const show = (next: DocumentVisibilityState) => act(async () => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(reads, 2);
    await show("hidden");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    assert.equal(reads, 2);
    update = "installer-unavailable";
    await show("visible");
    assert.equal(reads, 3);
    assert.equal(shown(), "installer-unavailable");
    update = "pending";
    await act(async () => result?.refresh());
    const pending = reads;
    await act(async () => root.unmount());
    await show("visible");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    assert.equal(reads, pending);
  } finally {
    await act(async () => root.unmount());
    visible.mockRestore();
    vi.useRealTimers();
  }
});
