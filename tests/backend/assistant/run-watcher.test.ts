import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { createAssistantRunWatcher } from "../../../src/backend/assistant/run-watcher.js";
import type { RunWatchStore } from "../../../src/backend/storage/sqlite/assistant-run-watches.js";
import { RunRecordSchema, type RunLifecycle } from "../../../src/models/run/record.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";

it("delivers a retained park and completion once each even when the chat and watcher restart", () => {
  const clock = manualClock(new Date(QUEUED_RUN.createdAt));
  const conversationId = randomUUID(), runId = QUEUED_RUN.envelope.runId;
  const at = IsoInstantSchema.parse(clock.now().toISOString());
  const records = new Map<string, ReturnType<RunWatchStore["pending"]>[number]>();
  const delivered = new Set<string>();
  let lifecycle: RunLifecycle = { state: "queued" }, accepting = false;
  const done = { schemaVersion: 1, kind: "done", expectedVersion: 1, authorizedAt: at,
    claim: { workerId: "fixture-worker", claimGeneration: 1 }, resultDigest: "a".repeat(64) };
  const store: RunWatchStore = {
    change: () => {},
    candidates: () => [{ conversationId, runId, since: at, cycle: 0, enqueuedAt: at, afterVersion: 1, needsRecorded: records.has("needs-you") }],
    firstPark: () => at,
    firstTerminal: () => undefined,
    deletedTerminal: () => undefined,
    observe(event) { if (!records.has(event.state)) records.set(event.state, event); },
    pending: () => [...records.values()].filter(event => !delivered.has(event.id)),
    delivered: id => { delivered.add(id); },
    view: () => ({ events: [...records.values()].filter(event => delivered.has(event.id)), needsYou: 0 }),
  };
  const lines: unknown[] = [];
  const watcher = () => createAssistantRunWatcher({ store, clock, atomic: work => work(), assertCurrent() {},
    run: () => RunRecordSchema.parse({ ...QUEUED_RUN, lifecycle, ...(lifecycle.state === "terminal" ? { version: 2, claimGeneration: 1, completion: done } : {}) }),
    batch: () => [], label: () => "Person Lookup",
    append(_event, part) { if (accepting) lines.push(part); return { state: accepting ? "appended" : "deferred" }; } });

  watcher().reconcile();
  assert.equal(store.pending(at).length, 1);
  assert.deepEqual(lines, []);

  lifecycle = { state: "terminal", outcome: "done", endedAt: at };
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
    store: { change: input => { changed.push(input); }, candidates: () => [], firstPark: () => undefined, firstTerminal: () => undefined,
      deletedTerminal: () => undefined,
      observe() {}, pending: () => [], delivered() {}, view: () => ({ events: [], needsYou: 0 }) },
  });
  watch.change(conversationId, selected.envelope.runId, "batch", "add");
  watch.change(conversationId, selected.envelope.runId, "batch", "remove");
  assert.deepEqual(changed, [
    { conversationId, scope: { kind: "batch", id: selected.sessionId }, action: "add", at: clock.now().toISOString(),
      members: [selected, other].map(row => ({ runId: row.envelope.runId, enqueuedAt: row.envelope.enqueuedAt, version: row.version, park: null })) },
    { conversationId, scope: { kind: "batch", id: selected.sessionId }, action: "remove", at: clock.now().toISOString(), members: [] },
  ]);
});
