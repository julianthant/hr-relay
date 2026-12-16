import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { createNotificationInbox } from "../../../../../src/backend/runs/notifications/inbox.js";
import type { NotificationObservationStatus } from "../../../../../src/backend/runs/notifications/observation.js";
import { readCommittedRunNotes } from "../../../../../src/backend/runs/queries/run-detail.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { createDashboardStreamHub, type DashboardStreamConnection, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { notificationSourceEventOf, notificationWireOf, type NotificationWire } from "../../../../../src/models/dashboard/notification-wire.js";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import { NotificationPublicationWireSchema, type DashboardStreamEnvelope, type StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import type { TimelineEventRecord } from "../../../../../src/models/events/timeline.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import baseDocument from "../../../../support/fixtures/dashboard/settings-story-document.json" with { type: "json" };
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { claimRunOf, DAY, queuedEventOf, taskEventsOf, traceOf, uuidOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";
import { makeLogFoldedWorld } from "../../../../support/helpers/backend/log-folded-world.js";
import { heldReader, manualTimers } from "./dashboard-stream.panel-reader.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const world of worlds.splice(0)) await world.dispose();
});

type SyncModel = Exclude<StreamRow["model"], "run-panel">;
type Change = Extract<DashboardStreamEnvelope, { type: "change" }>;
const OPEN_RUN = RunIdSchema.parse(uuidOf(2));
const READY: NotificationObservationStatus = { state: "ready", pending: 0 };
const STORAGE_EVENT = { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "a".repeat(64) };
const BASE_SETTINGS = EditableSettingsWireSchema.parse(baseDocument);

function settingsAt(revision: number): EditableSettingsWire {
  const { runtimeStatus } = BASE_SETTINGS;
  assert.ok(runtimeStatus.state === "current");
  return EditableSettingsWireSchema.parse({ ...BASE_SETTINGS, revision,
    runtimeStatus: { state: "current", identity: { ...runtimeStatus.identity, settingsRevision: revision } } });
}

function rowSource<Value>(value: Value, held: boolean) {
  const reads: PromiseWithResolvers<Value>[] = [];
  const listeners = new Set<() => void>();
  return {
    reads,
    changed: () => { for (const listener of [...listeners]) listener(); },
    source: {
      read: (): Value | Promise<Value> => {
        if (!held) return value;
        const read = Promise.withResolvers<Value>();
        reads.push(read);
        return read.promise;
      },
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
}

async function harness(options: Readonly<{ pending: readonly SyncModel[]; maxPending?: number }>) {
  const world = await makeLogFoldedWorld({ profileFixture: profileFixtures.create });
  worlds.push(world);
  queuedEventOf(world, { seed: 1 });
  queuedEventOf(world, { seed: 2 });
  claimRunOf(world, 1);
  claimRunOf(world, 2);
  const inbox = createNotificationInbox({ authority: world.database, clock: world.clock, ids: sequentialIdFactory("f"),
    runReader: world.runReader, actorId: "local-operator" });
  const status = rowSource(READY, options.pending.includes("notification-status"));
  const list = rowSource<NotificationWire[]>([], options.pending.includes("notification-list"));
  const settings = rowSource(settingsAt(2), options.pending.includes("settings"));
  const reader = heldReader(), timers = manualTimers();
  let noteListener: ((notes: readonly TimelineEventRecord[]) => void) | undefined;
  const hub = createDashboardStreamHub({
    projection: world.projection, maxPending: options.maxPending, schedule: timers.schedule, clock: { monotonicMs: () => 0 },
    backfillGaps: { detected: () => assert.fail("unexpected backfill gap") },
    runPanels: { read: (runId, signal) => reader.read(runId, signal), describeRefusal: failureStatus,
      committedNotes: {
        subscribe: listener => {
          noteListener = listener;
          return () => { noteListener = undefined; };
        },
        project: (runId, records) => readCommittedRunNotes({ runReader: world.runReader, descriptors: { resolve: () => ({}) } }, runId, records),
      },
    },
    notificationStatus: status.source, notificationList: list.source, settings: settings.source,
    notificationPublications: { subscribe: callback => inbox.onPublication(callback), target: () => ({ kind: "storage" }), project: publication => {
      const { notification, event, sourceId, durable } = publication;
      const { actorId, notificationId } = notification;
      const wire = NotificationPublicationWireSchema.parse({ sourceId, actorId, durable,
        notification: notificationWireOf(notification, world.clock.nowMs(), { context: { state: "not-applicable" },
          sourceEvent: notificationSourceEventOf(notification, { actorId, notificationId, event, adopted: false }) }) });
      return { publication: wire, listed: wire.notification };
    } },
  });
  hubs.push(hub);
  const resume = (cursor: string = world.projection.cursor()) =>
    hub.connect({ day: DAY, run: OPEN_RUN, lastEventId: cursor, lastProjectionGeneration: world.projection.generation() });
  const publish = (identity: string) =>
    inbox.publish(STORAGE_EVENT, { identity: identity.repeat(64), occurredAt: world.clock.now().toISOString() });
  const commitNote = (message: string) => {
    createNoteTimelineWriter({ repository: world.timeline, clock: world.clock }).emitNote({ workflow: "person-lookup",
      address: { runId: OPEN_RUN, traceId: traceOf(2), attempt: 1, spanPath: traceOf(2) }, level: "step", message });
    const note = world.timeline.page({ runId: OPEN_RUN }).findLast(record => record.payload.kind === "note");
    assert.ok(note !== undefined && noteListener !== undefined);
    noteListener([note]);
  };
  return { world, hub, reader, timers, status, list, settings, resume, publish, commitNote };
}

type Harness = Awaited<ReturnType<typeof harness>>;

const tick = (): Promise<undefined> => new Promise(resolve => setImmediate(() => resolve(undefined)));

async function readyChange(connection: DashboardStreamConnection): Promise<Change> {
  const envelope = await Promise.race([connection.next(), tick()]);
  assert.ok(envelope?.type === "change", "a change is ready without another read settling");
  return envelope;
}

async function panelBeforeRows(connection: DashboardStreamConnection, reader: Harness["reader"], rowRevision: number): Promise<Change> {
  reader.reads.at(-1)?.resolve(rowRevision);
  const change = await readyChange(connection);
  const panel = change.rows.find(row => row.model === "run-panel")?.value;
  assert.ok(panel?.state === "available", "the open run's panel is delivered");
  assert.equal(panel.detail.rowRevision, rowRevision);
  return change;
}

function settingsOf(change: Change) {
  return change.rows.find(row => row.model === "settings")?.value;
}

function settingsRevision(change: Change): number | undefined {
  const value = settingsOf(change);
  return value?.state === "available" ? value.value.revision : undefined;
}

const cursorNumber = (cursor: string): number => Number(cursor.slice(3));

describe("a resumed stream whose run panel is ready first", () => {
  it.each<{ model: SyncModel; settled: SyncModel[]; answer: (rows: Harness) => void }>([
    { model: "settings", settled: ["notification-status", "notification-list"], answer: rows => rows.settings.reads[0].resolve(settingsAt(3)) },
    { model: "notification-status", settled: ["notification-list", "settings"], answer: rows => rows.status.reads[0].resolve(READY) },
    { model: "notification-list", settled: ["notification-status", "settings"], answer: rows => rows.list.reads[0].resolve([]) },
  ])("delivers the panel and the settled rows before a pending $model read, then that row", async ({ model, settled, answer }) => {
    const rows = await harness({ pending: [model] });
    const held = rows.world.projection.cursor();
    const resumed = await rows.resume(held);
    assert.deepEqual(resumed.initial.map(({ type }) => type), ["hello", "health"]);

    const panel = await panelBeforeRows(resumed, rows.reader, 3);
    assert.equal(panel.after, held);
    assert.deepEqual(panel.rows.map(row => row.model), [...settled, "run-panel"]);
    assert.equal(resumed.pending, 1, "the pending row is still owed");

    answer(rows);
    const row = await readyChange(resumed);
    assert.equal(row.after, panel.cursor);
    assert.ok(cursorNumber(row.cursor) > cursorNumber(panel.cursor));
    assert.deepEqual(row.rows.map(({ model: delivered, value }) => [delivered, value.state]), [[model, "available"]]);
    assert.equal(resumed.pending, 0, "each row is delivered once");
  });

  it("keeps replayed entries first and newer changes behind the pending row", async () => {
    const { world, reader, settings, resume, publish } = await harness({ pending: ["settings"] });
    const held = world.projection.cursor();
    taskEventsOf(world, 1, "searching");
    await publish("b");
    const resumed = await resume(held);
    assert.deepEqual(resumed.initial.map(({ type }) => type), ["hello", "health", "change", "notification-publication"]);
    const replayed = resumed.initial[2];
    assert.ok(replayed?.type === "change");
    assert.equal(replayed.after, held);

    const panel = await panelBeforeRows(resumed, reader, 3);
    assert.equal(panel.after, replayed.cursor);
    taskEventsOf(world, 1, "selecting");
    await publish("c");
    settings.changed();
    settings.reads[1].resolve(settingsAt(4));
    await tick();
    settings.reads[0].resolve(settingsAt(3));
    await tick();

    const later: DashboardStreamEnvelope[] = [];
    while (resumed.pending > 0) later.push(await resumed.next() ?? assert.fail("the stream ended"));
    const changes = later.filter(envelope => envelope.type === "change");
    assert.deepEqual(changes.map(settingsRevision).filter(revision => revision !== undefined), [3, 4], "the older read never lands on the newer one");
    assert.equal(settingsRevision(changes[0]), 3, "the handoff's row precedes every live change");
    assert.equal(changes.filter(({ day }) => day !== undefined).length, 1);
    const sources = [...resumed.initial, ...later].flatMap(envelope => envelope.type === "notification-publication" ? [envelope.publication.sourceId] : []);
    assert.equal(sources.length, 2);
    assert.equal(new Set(sources).size, 2, "each publication is delivered once");
    let after = panel.cursor;
    for (const change of changes) {
      assert.equal(change.after, after, "each change follows the one before it");
      after = change.cursor;
    }
    const cursors = [panel, ...later].flatMap(envelope => "cursor" in envelope ? [cursorNumber(envelope.cursor)] : []);
    assert.deepEqual(cursors, [...cursors].sort((left, right) => left - right));
  });

  it.each<{ label: string; fail: (rows: Harness) => void }>([
    { label: "is refused", fail: ({ settings }) => settings.reads[0].reject(new Error("settings read failed")) },
    { label: "passes its deadline", fail: ({ timers }) => { timers.fire(); } },
  ])("reports a pending row that $label after the panel, then its retried value", async ({ fail }) => {
    const rows = await harness({ pending: ["settings"] });
    const resumed = await rows.resume();
    const panel = await panelBeforeRows(resumed, rows.reader, 3);

    fail(rows);
    const failed = await readyChange(resumed);
    assert.equal(failed.after, panel.cursor);
    assert.equal(settingsOf(failed)?.state, "unavailable");
    rows.settings.reads[0].resolve(settingsAt(3));
    assert.equal(rows.timers.fire(), 1, "the unavailable row arms one retry");
    rows.settings.reads[1].resolve(settingsAt(4));
    assert.equal(settingsRevision(await readyChange(resumed)), 4);
    assert.equal(resumed.pending, 0, "the late first answer is not delivered");
    assert.equal(rows.timers.live(), 0);
  });

  it("releases the pending row and an unanswered panel when the connection closes", async () => {
    const { hub, reader, settings, timers, resume } = await harness({ pending: ["settings"] });
    const resumed = await resume();
    await panelBeforeRows(resumed, reader, 3);
    const waiting = resumed.next();
    resumed.close();
    assert.equal(await waiting, undefined);

    const unanswered = await resume();
    assert.equal(reader.reads.length, 2);
    unanswered.close();
    assert.equal(reader.reads[1].signal.aborted, true);
    assert.equal(hub.subscriberCount(), 0);
    for (const read of settings.reads) read.reject(new Error("settings read failed"));
    await tick();
    assert.equal(timers.live(), 0, "no retry is armed for a closed connection");
    settings.changed();
    assert.equal(settings.reads.length, 2, "a closed connection starts no read");
  });

  it("reads the row again when the connection drops between the panel and the row", async () => {
    const { reader, settings, resume } = await harness({ pending: ["settings"] });
    const dropped = await resume();
    const panel = await panelBeforeRows(dropped, reader, 3);
    dropped.close();

    const resumed = await resume(panel.cursor);
    assert.deepEqual(resumed.initial.map(({ type }) => type), ["hello", "health"]);
    settings.reads[0].resolve(settingsAt(3));
    const next = await panelBeforeRows(resumed, reader, 4);
    assert.equal(next.after, panel.cursor);
    assert.equal(settingsOf(next), undefined, "the dropped connection's read is not delivered here");
    settings.reads[1].resolve(settingsAt(4));
    assert.equal(settingsRevision(await readyChange(resumed)), 4);
    assert.equal(resumed.pending, 0);
  });

  it("keeps the whole live bound beside the pending row and resets past it", async () => {
    const { world, reader, settings, resume } = await harness({ pending: ["settings"], maxPending: 2 });
    const resumed = await resume();
    await panelBeforeRows(resumed, reader, 3);
    taskEventsOf(world, 1, "searching");
    taskEventsOf(world, 1, "selecting");
    assert.equal(resumed.pending, 3, "the handoff's row takes no live place");
    taskEventsOf(world, 1, "reading");
    assert.equal(resumed.pending, 1);
    const reset = await resumed.next();
    assert.ok(reset?.type === "reset-required");
    assert.equal(reset.reason, "cursor-expired");
    assert.equal(reset.cursor, world.projection.cursor());
    settings.reads[0].resolve(settingsAt(3));
    await tick();
    assert.equal(resumed.pending, 0, "a read owed before the reset is not delivered after it");
  });

  it("counts each note that passes the pending row toward the live bound", async () => {
    const { world, reader, settings, resume, commitNote } = await harness({ pending: ["settings"], maxPending: 2 });
    const resumed = await resume();
    await panelBeforeRows(resumed, reader, 3);
    for (const message of ["first", "second", "third"]) commitNote(message);
    assert.equal(resumed.pending, 1, "the third undelivered note collapses the queue to one reset");
    const reset = await resumed.next();
    assert.ok(reset?.type === "reset-required");
    assert.equal(reset.reason, "cursor-expired");
    assert.equal(reset.cursor, world.projection.cursor());
    settings.reads[0].resolve(settingsAt(3));
    await tick();
    assert.equal(resumed.pending, 0, "the discarded row is not delivered when its read settles");
  });

  it("keeps the pending row outside the live bound after notes pass it", async () => {
    const { reader, settings, resume, commitNote } = await harness({ pending: ["settings"], maxPending: 2 });
    const resumed = await resume();
    const panel = await panelBeforeRows(resumed, reader, 3);
    const nextNote = async () => {
      const envelope = await resumed.next();
      assert.ok(envelope?.type === "run-notes");
      return envelope.notes.map(note => note.message);
    };
    commitNote("first");
    commitNote("second");
    assert.deepEqual(await nextNote(), ["first"]);
    commitNote("third");
    assert.equal(resumed.pending, 3, "two live notes and the handoff's row fit");
    assert.deepEqual(await nextNote(), ["second"]);
    assert.deepEqual(await nextNote(), ["third"]);
    settings.reads[0].resolve(settingsAt(3));
    const row = await readyChange(resumed);
    assert.equal(row.after, panel.cursor);
    assert.equal(settingsRevision(row), 3);
    assert.equal(resumed.pending, 0);
  });
});
