import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { composeSettings } from "../../../../../src/backend/app/composition/dashboard/settings.js";
import { resolveConfigWithProvenance } from "../../../../../src/backend/app/config/resolve.js";
import { buildSettingsEditor } from "../../../../../src/backend/runs/queries/settings-editor.js";
import { activeSettingsRuntimeIdentity, createProtectedSettingsRuntimeReader } from "../../../../../src/backend/runtime/settings/settings-runtime.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerShellEventRoute } from "../../../../../src/backend/transports/http/routes/shell-reads.js";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { hostConfigFacts } from "../../../../../src/models/config/host-display.js";
import { initialProtectedStoreRecord } from "../../../../../src/models/config/protected-settings.js";
import { initialSettingsFileRecord, settingsRuntimeIdentity } from "../../../../../src/models/config/settings.js";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope, type StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import { DAY, makeWorld, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createCredentialStore } from "../../../../support/helpers/synthetic-storage-admission.js";

const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => { for (const hub of hubs.splice(0)) hub.close(); for (const world of worlds.splice(0)) await world.dispose(); });

async function setup(failingRead: () => EditableSettingsWire | Promise<EditableSettingsWire> = () => {
  throw Object.assign(new Error("PRIVATE_SETTINGS_ERROR"), { code: "STORAGE_PROFILE_NEWER_VERSION" });
}) {
  const world = await makeWorld(); worlds.push(world);
  const record = initialSettingsFileRecord();
  const fingerprint = resolveConfigWithProvenance({}, hostConfigFacts({}), world.clock).fingerprint;
  const initial = buildSettingsEditor({ protectedSettings: createProtectedSettingsRuntimeReader({ read: initialProtectedStoreRecord }),
    settings: { read: () => ({ record, runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, fingerprint) } }) },
    environment: {}, clock: world.clock });
  let document: EditableSettingsWire = initial, throws = false;
  const listeners = new Set<() => void>(), diagnostics: unknown[] = [];
  const timers: { delayMs: number; task: () => void; cancelled: boolean }[] = [];
  const hub = createDashboardStreamHub({
    projection: world.projection,
    readDiagnostics: { writer: { emit: event => diagnostics.push(event) }, onLoggingFault: () => assert.fail("unexpected logging fault") },
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    settings: {
      read: () => throws ? failingRead() : document,
      onChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    schedule: (delayMs, task) => { const timer = { delayMs, task, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
  }); hubs.push(hub);
  return {
    world, hub, initial, listeners, diagnostics,
    commit: (revision: number) => {
      assert(initial.runtimeStatus.state === "current");
      document = EditableSettingsWireSchema.parse({ ...initial, revision,
        runtimeStatus: { state: "current", identity: { ...initial.runtimeStatus.identity, settingsRevision: revision } } });
      for (const listener of [...listeners]) listener();
    },
    failReads: (value: boolean) => { throws = value; },
    fire: () => { const due = timers.splice(0).filter(timer => !timer.cancelled); for (const timer of due) timer.task(); return due; },
  };
}

type SettingsRow = Extract<StreamRow, { model: "settings" }>;
const settingsOf = (envelope: DashboardStreamEnvelope | undefined): SettingsRow["value"] | undefined => {
  if (envelope?.type !== "snapshot" && envelope?.type !== "change") return undefined;
  return envelope.rows.find((row): row is SettingsRow => row.model === "settings")?.value;
};
const revisionOf = (envelope: DashboardStreamEnvelope | undefined): number | undefined => {
  const value = settingsOf(envelope);
  return value?.state === "available" ? value.value.revision : undefined;
};

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<DashboardStreamEnvelope> {
  const { value } = await reader.read();
  assert.ok(value, "the connection ended before the event");
  const data = new TextDecoder().decode(value).split("\n").find(line => line.startsWith("data: "));
  assert.ok(data, "the event carries SSE data");
  return DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
}

it("serves the first day snapshot while the composed Settings lane is blocked, then delivers its refusal", async () => {
  const world = await makeWorld(); worlds.push(world);
  const lane = Promise.withResolvers<never>();
  const requested = Promise.withResolvers<void>();
  let readCount = 0;
  const { editable, onChange } = composeSettings({ database: world.database, clock: world.clock,
    environment: {}, hostFacts: hostConfigFacts({}), active: activeSettingsRuntimeIdentity,
    credentials: createCredentialStore({ stateRoot: world.stateRoot }),
    readLanes: { read: () => { readCount++; requested.resolve(); return lane.promise; } } });
  const hub = createDashboardStreamHub({ projection: world.projection, clock: world.clock,
    backfillGaps: { detected: () => assert.fail("unexpected backfill gap") }, settings: { read: editable, onChange } });
  hubs.push(hub);
  const app: DashboardApp = new Hono();
  registerShellEventRoute(app, { hub });
  const response = await app.request(`/events/v1?topics=dashboard-day:${DAY}`);
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const refusal = Object.assign(new Error("lane read refused"), { code: "STORAGE_PROFILE_NEWER_VERSION" });
  try {
    assert.equal((await readEvent(reader)).type, "hello");
    await requested.promise;
    const snapshot = await Promise.race([readEvent(reader), new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)))]);
    assert.ok(snapshot?.type === "snapshot", "the day arrives before the Settings lane answers");
    assert.equal(settingsOf(snapshot), undefined);
    assert.equal(readCount, 1);

    lane.reject(refusal);
    const next = await readEvent(reader);
    const change = next.type === "health" ? await readEvent(reader) : next;
    assert.ok(change.type === "change");
    assert.equal(change.after, snapshot.cursor);
    assert.equal(change.day, undefined);
    const settings = settingsOf(change);
    assert.ok(settings?.state === "unavailable");
    assert.equal(settings.error.code, "DASHBOARD_READ_FAILED");
    assert.equal(settings.error.retryable, true);
  } finally {
    lane.reject(refusal);
    await reader.cancel();
  }
});

it("carries the settings row in the snapshot and one rows-only change per commit", async () => {
  const { hub, initial, commit } = await setup();
  const connection = await hub.connect({ day: DAY });
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
  assert(snapshot?.type === "snapshot");
  assert.deepEqual(snapshot.rows, [{ model: "settings", key: "editable", value: { state: "available", value: initial } }]);

  commit(initial.revision + 1);

  const change = await connection.next();
  assert(change?.type === "change");
  assert.equal(change.day, undefined, "a settings change carries no day part");
  assert.equal(change.after, snapshot.cursor);
  assert.equal(revisionOf(change), initial.revision + 1);
  assert.equal(connection.pending, 0, "one commit, one row");
  connection.close();
});

it("carries the settings row in a resumed handoff", async () => {
  const { world, hub, initial } = await setup();
  const first = await hub.connect({ day: DAY });
  const held = world.projection.cursor();
  first.close();
  const resumed = await hub.connect({ day: DAY, lastEventId: held, lastProjectionGeneration: world.projection.generation() });
  assert.equal(revisionOf(resumed.initial.at(-1)), initial.revision);
  resumed.close();
});

it("sends a first settings row that cannot be read as unavailable, then the retry's document", async () => {
  const { hub, initial, failReads, fire, diagnostics } = await setup();
  failReads(true);
  const connection = await hub.connect({ day: DAY });
  assert.equal(settingsOf(connection.initial.find(envelope => envelope.type === "snapshot"))?.state, "unavailable");
  const [outcome] = diagnostics;
  assert.ok(outcome && typeof outcome === "object" && "correlationId" in outcome && typeof outcome.correlationId === "string");
  assert.match(outcome.correlationId, /^[0-9a-f-]{36}$/u);
  expect(diagnostics).toEqual([expect.objectContaining({ area: "settings", code: "DASHBOARD_READ_FAILED" }),
    expect.objectContaining({ category: "sse", area: "settings", code: "STORAGE_PROFILE_NEWER_VERSION", correlationId: outcome.correlationId })]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_SETTINGS_ERROR/u);
  failReads(false);
  assert.deepEqual(fire().map(timer => timer.delayMs), [5_000]);
  assert.equal(revisionOf(await connection.next()), initial.revision);
  assert.equal(fire().length, 0, "an available row is not read again");
  connection.close();
});

it.each([
  { label: "thrown schema", read: () => { throw new z.ZodError([]); }, code: "SCHEMA_INVALID" },
  { label: "nested rejected schema", read: () => Promise.reject(new Error("PRIVATE_SETTINGS_ERROR", { cause: new z.ZodError([]) })), code: "SCHEMA_INVALID" },
  { label: "unknown code", read: () => { throw Object.assign(new Error(), { code: "PRIVATE_SETTINGS_CODE" }); }, code: "ROW_REFUSAL_UNDESCRIBED" },
])("keeps the $label cause beside a direct Settings refusal", async ({ read, code }) => {
  const { hub, failReads, diagnostics } = await setup(read);
  failReads(true);
  const connection = await hub.connect({ day: DAY });
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot") ?? await connection.next();
  assert.ok(snapshot?.type === "snapshot");
  const initialRow = settingsOf(snapshot) ?? connection.initial.map(settingsOf).find(value => value !== undefined);
  const row = initialRow ?? settingsOf(await connection.next());
  assert.ok(row?.state === "unavailable");
  assert.equal(row.error.code, "DASHBOARD_READ_FAILED");
  const [outcome] = diagnostics;
  assert.ok(outcome && typeof outcome === "object" && "correlationId" in outcome && typeof outcome.correlationId === "string");
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "DASHBOARD_READ_FAILED", correlationId: outcome.correlationId }),
    expect.objectContaining({ code, reason: "row-read-cause", correlationId: outcome.correlationId }),
  ]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/u);
  connection.close();
});

it("sends a commit whose row cannot be read as unavailable, then the retried document", async () => {
  const { hub, initial, commit, failReads, fire } = await setup();
  const connection = await hub.connect({ day: DAY });
  failReads(true);
  commit(initial.revision + 1);
  assert.equal(settingsOf(await connection.next())?.state, "unavailable");
  failReads(false);
  fire();
  assert.equal(revisionOf(await connection.next()), initial.revision + 1);
  connection.close();
});

it("drops its commit listener on close", async () => {
  const { hub, listeners } = await setup();
  assert.equal(listeners.size, 1);
  hub.close();
  assert.equal(listeners.size, 0);
});

async function asyncSetup() {
  const base = await setup();
  const reads: PromiseWithResolvers<EditableSettingsWire>[] = [];
  const listeners = new Set<() => void>();
  const timers: { task: () => void; cancelled: boolean }[] = [];
  const hub = createDashboardStreamHub({
    projection: base.world.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    settings: {
      read: () => { const read = Promise.withResolvers<EditableSettingsWire>(); reads.push(read); return read.promise; },
      onChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    schedule: (_delayMs, task) => { const timer = { task, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
  }); hubs.push(hub);
  const settle = async (read: PromiseWithResolvers<EditableSettingsWire> | undefined, value: EditableSettingsWire | "unavailable") => {
    assert.ok(read !== undefined, "the hub asked for the row");
    if (value === "unavailable") read.reject(new Error("settings read failed")); else read.resolve(value);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { hub, initial: base.initial, reads, settle,
    commit: () => { for (const listener of [...listeners]) listener(); },
    armed: () => timers.filter(timer => !timer.cancelled),
    fire: () => { const due = timers.splice(0).filter(timer => !timer.cancelled); for (const timer of due) timer.task(); } };
}

async function take(connection: Awaited<ReturnType<DashboardStreamHub["connect"]>>, count: number): Promise<DashboardStreamEnvelope[]> {
  const out: DashboardStreamEnvelope[] = [];
  while (out.length < count) {
    const envelope = await connection.next() ?? assert.fail("the stream ended");
    if (settingsOf(envelope) !== undefined) out.push(envelope);
  }
  return out;
}

it("re-reads a row whose last delivered value was unavailable when the initial read answers after a later one", async () => {
  const { hub, initial, reads, settle, commit, armed, fire } = await asyncSetup();
  const connection = await hub.connect({ day: DAY });
  commit();
  await settle(reads[1], "unavailable");
  await settle(reads[0], initial);
  const delivered = await take(connection, 2);
  assert.deepEqual(delivered.map(envelope => settingsOf(envelope)?.state), ["available", "unavailable"], "delivery follows dispatch order");
  assert.equal(armed().length, 1, "the connection is owed the value it last received as unavailable");
  fire();
  await settle(reads[2], initial);
  assert.equal(revisionOf(await connection.next()), initial.revision);
  connection.close();
});

it("re-reads a row whose last delivered update was unavailable when an earlier update answers after it", async () => {
  const { hub, initial, reads, settle, commit, armed } = await asyncSetup();
  const connection = await hub.connect({ day: DAY });
  await settle(reads[0], initial);
  await take(connection, 1);
  commit(); commit();
  await settle(reads[2], "unavailable");
  await settle(reads[1], initial);
  const delivered = await take(connection, 2);
  assert.deepEqual(delivered.map(envelope => settingsOf(envelope)?.state), ["available", "unavailable"]);
  assert.equal(armed().length, 1, "the newest delivered value was unavailable, so a retry is armed");
  connection.close();
});

it("arms no retry when a later read delivered a good value after an earlier unavailable one", async () => {
  const { hub, initial, reads, settle, commit, armed } = await asyncSetup();
  const connection = await hub.connect({ day: DAY });
  commit();
  await settle(reads[1], initial);
  await settle(reads[0], "unavailable");
  const delivered = await take(connection, 2);
  assert.deepEqual(delivered.map(envelope => settingsOf(envelope)?.state), ["unavailable", "available"]);
  assert.equal(armed().length, 0, "the connection last received a good value");
  connection.close();
});
