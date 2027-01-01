// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import type { DashboardClient, RowStoreWriter, SubscriptionState } from "../../../src/dashboard/client/index.js";
import { deriveSettingsPatchFingerprint } from "../../../src/models/config/settings.js";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type StreamRow } from "../../../src/models/dashboard/subscription.js";
import type { EditableSettingsWire } from "../../../src/models/dashboard/settings-editor.js";
import { SettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { ProjectionCursorSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

const path = "preferences.notifications.failures";
const toggle = () => document.querySelector<HTMLInputElement>(`[data-settings-path="${path}"] input[role="switch"]`);
const value = (document: EditableSettingsWire) => document.sections.flatMap(section => section.leaves).find(leaf => leaf.path === path)?.settingsValue;

type Journey = Awaited<ReturnType<typeof world.open>>;
type PendingRead = { document: EditableSettingsWire; signal: AbortSignal; release: () => Promise<void> };

function assertSuperseded({ signal }: PendingRead, message = "applying the row supersedes the pending editor read synchronously") {
  assert.equal(signal.aborted, true, message);
  const reason: unknown = signal.reason;
  assert.ok(typeof reason === "object" && reason !== null && "name" in reason);
  assert.equal(reason.name, "AbortError");
}

type RowObserver = (rows: readonly StreamRow[]) => void;

function holdSettingsRows(store: RowStoreWriter, applied: RowObserver) {
  const pending: Extract<StreamRow, { model: "settings" }>[] = [];
  let released = false;
  const writer: RowStoreWriter = {
    ...store,
    reset() {
      pending.length = 0;
      store.reset();
    },
    apply(rows, revision) {
      if (released) store.apply(rows, revision);
      else {
        pending.push(...rows.filter(row => row.model === "settings"));
        store.apply(rows.filter(row => row.model !== "settings"), revision);
      }
      applied(rows);
    },
  };
  function deliver(read: PendingRead, document = read.document) {
    const latest = pending.at(-1);
    assert.ok(latest && latest.value.state === "available");
    assert.deepEqual(latest.value.value, document);
    if (document === read.document) {
      assert.equal(store.settings(), undefined);
      assert.ok(toggle() === null);
    } else {
      assert.deepEqual(store.settings()?.document, read.document);
      assert.equal(document.revision, read.document.revision + 1);
    }
    assert.equal(read.signal.aborted, false, "the editor is still waiting for its original read");
    released = true;
    store.apply(pending.splice(0));
    assert.equal(store.settings()?.document, latest.value.value);
    assertSuperseded(read);
  }
  function deliverEqual(read: PendingRead) {
    const latest = pending.at(-1);
    assert.ok(latest && latest.value.state === "available");
    assert.deepEqual(latest.value.value, read.document);
    store.apply(pending.splice(0));
    assert.equal(store.settings()?.document, latest.value.value);
    assert.equal(read.signal.aborted, false, "the retained revision leaves the refresh pending");
  }
  return { writer, deliver, deliverEqual, ready: () => pending.length > 0 };
}

function holdReads(client: DashboardClient, count: number, failFirst: boolean) {
  const reads: PendingRead[] = [];
  let started = 0;
  let applied: RowObserver | undefined;
  let active: ReturnType<typeof holdSettingsRows> | undefined;
  let connection: SubscriptionState["state"] | undefined;
  let cursor: string | undefined;
  let day: string | undefined;
  let holdLive = false;
  let resume: (() => void) | undefined;
  const observed: DashboardClient = {
    ...client,
    async editableSettings(options) {
      if (++started > count) return client.editableSettings(options);
      const signal = options?.signal;
      assert.ok(signal);
      const fail = failFirst && started === 1;
      const document = await client.editableSettings(options);
      const release = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      reads.push({ document, signal, release: () => {
        release.resolve();
        return completed.promise;
      } });
      await release.promise;
      completed.resolve();
      if (fail) throw new Error("Settings GET unavailable");
      return document;
    },
    subscribeDay(input) {
      assert.ok(input.rows);
      const gate = holdSettingsRows(input.rows, rows => applied?.(rows));
      active = gate;
      day = input.day;
      return client.subscribeDay({
        ...input,
        rows: gate.writer,
        onDay(frame, next, counts) {
          assert.equal(frame.day, input.day);
          cursor = next ?? frame.snapshotCursor;
          input.onDay(frame, next, counts);
        },
        onState(state) {
          const publish = () => {
            connection = state.state;
            input.onState(state);
          };
          if (state.state === "live" && holdLive) {
            resume = publish;
          } else publish();
        },
      });
    },
  };
  function deliver(read: PendingRead, document = read.document) {
    assert.equal(started, count);
    assert.ok(active && active.ready());
    active.deliver(read, document);
  }
  return {
    observeRows(callback?: RowObserver) { applied = callback; },
    observed, deliver, reads, day: () => day, cursor: () => cursor, connection: () => connection,
    ready: () => connection === "live" && active?.ready() || undefined,
    replacement: () => resume && active?.ready() || undefined,
    holdLive: () => { holdLive = true; },
    deliverEqual(read: PendingRead) {
      assert.ok(active && active.ready());
      active.deliverEqual(read);
    },
    resume() {
      assert.ok(resume);
      holdLive = false;
      resume();
      resume = undefined;
    },
    release: () => Promise.all(reads.map(read => read.release())),
  };
}

type Held = ReturnType<typeof holdReads>;
type StreamControl = Extract<DashboardStreamEnvelope, { type: "reset-required" }>;

type ResumePosition = { cursor: string; generation: string };

type ProjectionChange = Extract<DashboardStreamEnvelope, { type: "change" }>;

function rowsOnly(frame: ProjectionChange): boolean {
  return !frame.day && !frame.monthCountResult && frame.rows.length > 0;
}

function throughFirstRows(receive: (frame: DashboardStreamEnvelope) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let buffer = "";
  return (chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) => {
    const blocks = (buffer + decoder.decode(chunk, { stream: true })).split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const data = block.split("\n").find(line => line.startsWith("data: "));
      const frame = data && DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
      if (frame) receive(frame);
      controller.enqueue(encoder.encode(block + "\n\n"));
      if (frame && frame.type === "change" && rowsOnly(frame)) return controller.terminate();
    }
  };
}

function observeResume(held: Held, headers: Headers, accepted: (position: ResumePosition) => void) {
  const pending: ProjectionChange[] = [];
  let cursor = headers.get("last-event-id");
  assert.ok(cursor);
  let generation: string | undefined;
  held.observeRows(rows => {
    const frame = pending.shift();
    assert.ok(frame && generation);
    assert.equal(frame.after, cursor);
    assert.deepEqual(rows, frame.rows);
    cursor = frame.cursor;
    if (!rowsOnly(frame)) return;
    assert.equal(pending.length, 0);
    held.observeRows();
    held.holdLive();
    accepted({ cursor: frame.cursor, generation });
  });
  return throughFirstRows(frame => {
    if (frame.type === "hello") {
      generation = String(frame.projectionGeneration);
      assert.equal(generation, headers.get("dashboard-projection-generation"));
    }
    assert.notEqual(frame.type, "snapshot", "the first reconnect must resume the existing projection");
    if (frame.type === "change") pending.push(frame);
  });
}

function observeTransport(origin: string, held: Held) {
  const attempts: unknown[] = [];
  const send = globalThis.fetch;
  const reconnect = Promise.withResolvers<void>();
  let resuming = false;
  let expected: ResumePosition | undefined;
  let handoff: { cursor: string | null; generation: string | null } | undefined;
  let stream: TransformStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const route = new URL(url instanceof Request ? url.url : url);
    if (route.origin !== origin) return send(url, init);
    if (route.pathname === "/api/v1/commands") {
      assert.ok(typeof init?.body === "string");
      attempts.push(JSON.parse(init.body));
    }
    if (route.pathname !== "/events/v1" || route.searchParams.get("topics") !== `dashboard-day:${held.day()}`) return send(url, init);
    const headers = new Headers(init?.headers ?? (url instanceof Request ? url.headers : undefined));
    if (expected) {
      handoff = { cursor: headers.get("last-event-id"), generation: headers.get("dashboard-projection-generation") };
      await reconnect.promise;
    }
    const response = await send(url, init);
    assert.ok(response.body);
    const inspect = resuming ? observeResume(held, headers, position => { expected = position; }) : undefined;
    resuming = false;
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      start(controller) { stream = controller; },
      transform(chunk, controller) {
        if (inspect) inspect(chunk, controller);
        else controller.enqueue(chunk);
      },
    })), response);
  });
  return {
    attempts,
    disconnect() {
      assert.ok(stream);
      resuming = true;
      stream.terminate();
    },
    rowsOnly: () => {
      assert.notEqual(held.connection(), "stopped", "the first resume must accept the queued frames in order");
      return expected;
    },
    handoff: () => handoff,
    reconnect: () => reconnect.resolve(),
    emit(envelope: StreamControl) {
      assert.ok(stream);
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(envelope)}\n\n`));
    },
  };
}

type Transport = ReturnType<typeof observeTransport>;

async function resetDuringRead(relay: Journey, held: Held, transport: Transport, initial: PendingRead) {
  const cursor = held.cursor();
  assert.ok(cursor);
  held.holdLive();
  transport.emit({ type: "reset-required", reason: "cursor-expired", cursor: ProjectionCursorSchema.parse(cursor) });
  const replacement = await relay.waitFor(() => held.reads[1], "the replacement Settings GET");
  assertSuperseded(initial, "the reset cancels the original read");
  assert.deepEqual(replacement.document, initial.document);
  await relay.waitFor(held.replacement, "the replacement Settings row before live");
  assert.equal(held.connection(), "connecting");
  await act(async () => held.deliver(replacement));
  await act(async () => held.resume());
  return replacement.document;
}

async function advanceSettings(client: DashboardClient, before: EditableSettingsWire, next: boolean, attempts: unknown[]) {
  assert.equal((await client.readProfileSession()).state, "active");
  const patch = { [path]: { set: next } };
  const command = SettingsCommandRequestSchema.parse({
    commandId: randomUUID(), family: "settings", type: "apply-settings", source: "dashboard",
    requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), target: { expectedRevision: before.revision },
    payload: { settingsSchemaHash: before.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
  const outcome = await client.applySettings(command);
  assert.equal(outcome.state, "applied");
  assert.deepEqual(attempts, [command]);
  attempts.length = 0;
  const newer = await client.editableSettings();
  assert.equal(newer.revision, before.revision + 1);
  assert.equal(value(newer), next);
  return newer;
}

async function refreshRetained(relay: Journey, held: Held, transport: Transport, initial: PendingRead) {
  await act(async () => { await initial.release(); });
  const control = await relay.waitFor(() => toggle() ?? undefined, "the loaded Failures switch");
  const previous = control.checked;
  await relay.press(() => document.body, /^Back to app, Close settings$/);
  await relay.waitFor(() => toggle() === null || undefined, "Settings to close");
  transport.disconnect();
  const expected = await relay.waitFor(transport.rowsOnly, "the first reconnect to apply a rows-only change and disconnect");
  await relay.waitFor(() => held.connection() === "reconnecting" || undefined, "the reconnecting day stream");
  await relay.press(() => document.body, /^Settings$/);
  const refresh = await relay.waitFor(() => held.reads[1], "the retained Settings refresh");
  assert.deepEqual(refresh.document, initial.document);
  assert.equal(toggle()?.checked, previous);
  await act(async () => held.deliverEqual(refresh));
  const newer = await advanceSettings(relay.client, refresh.document, !previous, transport.attempts);
  assert.deepEqual(await relay.waitFor(transport.handoff, "the final resume cursor and generation"), expected);
  transport.reconnect();
  await relay.waitFor(held.replacement, "the resumed row with live delivery held at the dashboard");
  assert.equal(held.connection(), "reconnecting");
  await act(async () => held.deliver(refresh, newer));
  await act(async () => held.resume());
  await relay.waitFor(() => held.connection() === "live" || undefined, "the recovered day stream");
  return newer;
}

async function saveOnce(relay: Journey, held: Held, before: EditableSettingsWire, attempts: unknown[]) {
  const control = await relay.waitFor(() => {
    const input = toggle();
    return input?.disabled === false ? input : undefined;
  }, "the enabled Failures switch");
  if (value(before) !== undefined) assert.equal(control.checked, value(before));
  const next = !control.checked;
  assert.deepEqual(attempts, []);
  await act(async () => control.click());
  await relay.waitFor(() => document.body.textContent?.includes("Saved Failures") || undefined, "the confirmed Settings save");
  assert.equal(attempts.length, 1);
  const command = SettingsCommandRequestSchema.parse(attempts[0]);
  assert.equal(command.source, "settings-surface");
  assert.equal(command.target.expectedRevision, before.revision);
  assert.deepEqual(command.payload.patch, { [path]: { set: next } });
  await act(async () => {
    await held.release();
  });
  assert.equal(toggle()?.checked, next);
  assert.equal(toggle()?.disabled, false);
  assert.equal(attempts.length, 1);
  const stored = await relay.client.editableSettings();
  assert.equal(stored.revision, before.revision + 1);
  assert.equal(value(stored), next);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}

async function retryAccount(relay: Journey, held: Held, initial: PendingRead) {
  await act(async () => { await initial.release(); });
  await relay.press(() => document.body, /^Retry$/);
  const retry = await relay.waitFor(() => held.reads[1], "the pending Account Retry GET");
  assert.deepEqual(retry.document, initial.document);
  await act(async () => held.deliver(retry));
  assert.equal([...document.querySelectorAll("button")].some(button =>
    button.textContent?.trim() === "Retry" || button.getAttribute("aria-label") === "Retry"), false);
  const general = [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Settings sections"] a')]
    .find(link => link.textContent?.trim() === "General");
  assert.ok(general);
  await act(async () => general.click());
  return retry.document;
}

it.each([
  { name: "preferences take the current stream row before the first Settings GET returns", scenario: "cold" },
  { name: "the current row supersedes Account Retry after the initial GET fails", scenario: "retry" },
  { name: "a reset replaces the pending GET and the new snapshot arrives before live", scenario: "reset" },
  { name: "a newer row supersedes a retained refresh on resume before the dashboard receives live", scenario: "retained" },
])("saves Failures once when $name", async ({ scenario }) => {
  const relay = await world.open();
  const held = holdReads(relay.client, scenario === "cold" ? 1 : 2, scenario === "retry");
  const transport = observeTransport(relay.origin, held);
  try {
    window.history.replaceState(null, "", scenario === "retry" ? "/?settings=account" : "/?settings=general");
    await screen.mountSurface(held.observed, createElement(DashboardApp));
    await loadLazyPages();
    const read = await relay.waitFor(() => held.reads[0], "the pending Settings GET");
    await relay.waitFor(held.ready, "the live subscription’s Settings row");
    let before = read.document;
    if (scenario === "reset") before = await resetDuringRead(relay, held, transport, read);
    else if (scenario === "retry") before = await retryAccount(relay, held, read);
    else if (scenario === "retained") before = await refreshRetained(relay, held, transport, read);
    else await act(async () => held.deliver(read));
    assert.equal(held.connection(), "live");
    await saveOnce(relay, held, before, transport.attempts);
  } finally {
    transport.reconnect();
    await held.release();
  }
}, 180_000);
