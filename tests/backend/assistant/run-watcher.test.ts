import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { createAssistantRunWatcher } from "../../../src/backend/assistant/run-watcher.js";
import type { RunWatchObservation, RunWatchStore } from "../../../src/backend/storage/sqlite/assistant-run-watches.js";
import type { AssistantRunWatchEvent } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";

it("delivers a retained park and completion once each even when the chat and watcher restart", () => {
  const clock = manualClock(new Date(QUEUED_RUN.createdAt));
  const conversationId = randomUUID(), runId = QUEUED_RUN.envelope.runId;
  const at = IsoInstantSchema.parse(clock.now().toISOString());
  const observed = { conversationId, runId, at, enqueuedAt: at, workflow: RunRecordSchema.parse(QUEUED_RUN).envelope.workflow, runNumber: null };
  const records: RunWatchObservation[] = [{ ...observed, id: randomUUID(), version: 2, outcome: "parked", state: "needs-you" }];
  const delivered = new Map<string, AssistantRunWatchEvent>();
  let accepting = false;
  const store: RunWatchStore = {
    runIdByNumber: () => undefined,
    change: () => {},
    pending: () => records.filter(event => !delivered.has(event.id)),
    delivered: event => { delivered.set(event.id, event); },
    runStates: () => [],
    view: () => ({ events: [...delivered.values()], needsYou: 0 }),
  };
  const lines: unknown[] = [];
  const watcher = () => createAssistantRunWatcher({ store, clock, atomic: work => work(), assertCurrent() {},
    run: () => undefined,
    batch: () => [], label: () => "Person Lookup",
    append(_event, part) { if (accepting) lines.push(part); return { state: accepting ? "appended" : "deferred" }; } });

  watcher().reconcile();
  assert.equal(store.pending(at).length, 1);
  assert.deepEqual(lines, []);

  records.push({ ...observed, id: randomUUID(), version: 3, outcome: "done", state: "finished" });
  accepting = true;
  const reopened = watcher();
  reopened.reconcile();
  reopened.reconcile();
  assert.deepEqual(reopened.view().events.map(event => event.state), ["needs-you", "finished"]);
  const link = { kind: "link", label: "View run", target: { kind: "run", runId, day: at.slice(0, 10), section: "logs" } };
  assert.deepEqual(lines, [
    { kind: "text", runs: [{ kind: "plain", text: "Person Lookup needs you. " }, link] },
    { kind: "text", runs: [{ kind: "plain", text: "Person Lookup finished. " }, link] },
  ]);
});

it("watches the active members of the selected batch and removes the requested scope", () => {
  const clock = manualClock(new Date(QUEUED_RUN.createdAt));
  const selected = RunRecordSchema.parse({ ...QUEUED_RUN, sessionId: randomUUID() });
  const finished = RunRecordSchema.parse({ ...selected, envelope: { ...selected.envelope, runId: randomUUID() },
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } });
  const other = RunRecordSchema.parse({ ...selected, envelope: { ...selected.envelope, runId: randomUUID() } });
  const changed: Parameters<RunWatchStore["change"]>[0][] = [], conversationId = randomUUID();
  const watch = createAssistantRunWatcher({ clock, atomic: work => work(), assertCurrent() {},
    run: id => id === selected.envelope.runId ? selected : undefined,
    batch: id => { assert.equal(id, selected.sessionId); return [selected, other, finished]; }, label: () => "Person Lookup", append: () => ({ state: "deferred" }),
    store: { change: input => { changed.push(input); }, runIdByNumber: () => undefined,
      pending: () => [], runStates: () => [], delivered() {}, view: () => ({ events: [], needsYou: 0 }) },
  });
  watch.change(conversationId, selected.envelope.runId, { kind: "batch", action: "add", selected: selected.envelope.runId });
  watch.change(conversationId, selected.envelope.runId, { kind: "batch", action: "remove", selected: selected.envelope.runId });
  assert.deepEqual(changed, [
    { conversationId, scope: { kind: "batch", id: selected.sessionId }, action: "add", at: clock.now().toISOString(),
      members: [selected, other].map(row => ({ runId: row.envelope.runId, version: row.version, park: null })) },
    { conversationId, scope: { kind: "batch", id: selected.sessionId }, action: "remove", at: clock.now().toISOString(), members: [] },
  ]);
});

it("reports a chat each time a run it follows changes state, also when the run parks again", () => {
  const conversationId = randomUUID();
  const other = randomUUID();
  const { runId } = RunRecordSchema.parse(QUEUED_RUN).envelope;
  const states = new Map([[conversationId, "parked-gate"], [other, "queued"]]);
  const changed: string[] = [];
  const watcher = createAssistantRunWatcher({
    clock: manualClock(new Date(QUEUED_RUN.createdAt)), atomic: work => work(), assertCurrent() {}, run: () => undefined, batch: () => [],
    label: () => "Person Lookup", append: () => ({ state: "deferred" }), changed: id => { changed.push(id); },
    store: { change() {}, runIdByNumber: () => undefined, pending: () => [], delivered() {}, view: () => ({ events: [], needsYou: 0 }),
      runStates: () => [...states].map(([id, state]) => ({ conversationId: id, runId, state, watching: 1 as const })) },
  });
  watcher.reconcile();
  watcher.reconcile();
  assert.deepEqual(changed, []);
  for (const state of ["queued", "parked-gate", "terminal", "queued"]) {
    states.set(conversationId, state);
    watcher.reconcile();
    watcher.reconcile();
  }
  assert.deepEqual(changed, Array.from({ length: 4 }, () => conversationId));
  states.delete(other);
  watcher.reconcile();
  assert.deepEqual(changed.at(-1), other);
});

it("reports a changed run state although storing a notice fails on every attempt", () => {
  const conversationId = randomUUID();
  const { envelope } = RunRecordSchema.parse(QUEUED_RUN);
  const clock = manualClock(new Date(QUEUED_RUN.createdAt));
  const at = IsoInstantSchema.parse(clock.now().toISOString());
  const notice: RunWatchObservation = { conversationId, runId: envelope.runId, at, enqueuedAt: at, workflow: envelope.workflow, runNumber: null,
    id: randomUUID(), version: 2, outcome: "parked", state: "needs-you" };
  let state = "queued";
  const changed: string[] = [];
  const watcher = createAssistantRunWatcher({
    clock, atomic: work => work(), assertCurrent() {}, run: () => undefined, batch: () => [], label: () => "Person Lookup",
    append: () => { throw new Error("synthetic storage fault"); }, changed: id => { changed.push(id); },
    store: { change() {}, runIdByNumber: () => undefined, pending: () => [notice], delivered() {}, view: () => ({ events: [], needsYou: 0 }),
      runStates: () => [{ conversationId, runId: envelope.runId, state, watching: 1 }] },
  });
  assert.throws(() => watcher.reconcile(), /synthetic storage fault/u);
  assert.deepEqual(changed, []);
  state = "parked-gate";
  assert.throws(() => watcher.reconcile(), /synthetic storage fault/u);
  assert.deepEqual(changed, [conversationId]);
});
