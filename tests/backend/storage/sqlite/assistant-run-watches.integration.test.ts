import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { AssistantToolRefusal } from "../../../../src/backend/assistant/plugins/plugin.js";
import { createAssistantRunWatcher } from "../../../../src/backend/assistant/run-watcher.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AssistantRunWatchEventSchema } from "../../../../src/models/dashboard/assistant.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";

it("recovers an undelivered watch after close and commits one chat line and marker together", async () => {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-28T18:00:00.000Z")), at = clock.now().toISOString();
  const conversationId = randomUUID(), messageId = randomUUID(), runId = randomUUID();
  const event = AssistantRunWatchEventSchema.parse({ id: randomUUID(), conversationId, state: "failed", at, title: "Person Lookup failed",
    target: { kind: "run", runId, day: "2026-11-28", section: "logs" } });
  const open = () => AuthorityDatabase.open(profile.admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "assistant-run-watch-fixture" },
    clock, undefined, undefined, undefined, boundProfileCredentials(profile.admission));
  const watcher = (database: AuthorityDatabase, failDelivery = false) => createAssistantRunWatcher({
    store: { ...database.authority.assistantRunWatches, delivered(id) {
      if (failDelivery) throw new Error("synthetic watch commit fault");
      database.authority.assistantRunWatches.delivered(id);
    } }, clock, assertCurrent() {}, atomic: work => database.withAuthorityTransaction(work),
    run: () => undefined, batch: () => [], label: () => "Person Lookup",
    append: (observed, part, now) => database.authority.assistantHistory.appendRunWatch(observed, part, now),
  });
  try {
    const database = open();
    try {
      database.bindAssistantEpoch(() => 1);
      const { assistantHistory: history, assistantRunWatches: watches } = database.authority;
      assert.equal(history.apply({ operation: "create", conversationId, title: "Run watch" }, at).state, "saved");
      assert.equal(history.accept({ conversationId, messageId, expectedRevision: 1, text: "Explain", modelText: "Explain",
        subjectRef: null, attachments: [], proposalAnswer: null, now: at }).state, "accepted");
      watches.observe(event, 0);
      watches.observe({ ...event, id: randomUUID() }, 0);
      watcher(database).reconcile();
      assert.deepEqual(watches.pending(at), [event]);
      assert.deepEqual(watcher(database).view().events, []);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId]);
    } finally { database.close(); }

    const reopened = open();
    try {
      const { assistantHistory: history, assistantRunWatches: watches } = reopened.authority;
      assert.equal(history.settleInterrupted(at), 1);
      assert.throws(() => watcher(reopened, true).reconcile(), /synthetic watch commit fault/u);
      assert.deepEqual(watches.pending(at), [event]);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId]);
      watcher(reopened).reconcile();
    } finally { reopened.close(); }

    const restored = open();
    try {
      const resumed = watcher(restored);
      resumed.reconcile();
      const { assistantHistory: history, assistantRunWatches: watches } = restored.authority;
      assert.deepEqual(watches.pending(at), []);
      assert.deepEqual(resumed.view().events, [event]);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId, event.id]);
      assert.deepEqual(history.replay(conversationId, 3, at), []);
    } finally { restored.close(); }
  } finally { await profile.close(); }
});

it.each(["parked", "park-before-watch", "park-after-watch", "removed", "deleted", "crash-deleted", "cancelling", "recovered", "rewatched"] as const)(
  "reconciles a watch for a %s run", async scenario => {
  const world = createRunRecordServiceTestWorld();
  try {
    const { database, clock, service, request, runtimeConfig, lifetime } = await world.fixture();
    const { assistantHistory: history, assistantRunWatches: store, runs } = database.authority;
    const run = scenario === "deleted" || scenario === "removed" ? world.created(service, request) : world.runningRun(service, request, runtimeConfig);
    const conversationId = randomUUID(), runId = run.envelope.runId;
    const now = () => clock.now().toISOString(), start = now();
    const watcher = createAssistantRunWatcher({ store, clock, assertCurrent() {}, atomic: work => database.withAuthorityTransaction(work),
      run: id => { const read = service.read(id); return read.state === "present" ? read.run : undefined; },
      batch: () => [], label: () => "Person Lookup",
      append: (event, part, now) => history.appendRunWatch(event, part, now) });
    assert.equal(history.apply({ operation: "create", conversationId, title: "Run watch" }, start).state, "saved");
    const current = () => {
      const read = service.read(runId); assert.equal(read.state, "present"); return read.run;
    };
    const park = () => {
      const claim = runClaim(current()); assert.ok(claim);
      assert.equal(service.workerTransition({ commandId: randomUUID(), runId,
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
        lifecycle: { state: "parked-gate", gateId: "approval", resumeAt: "crm-dates", parkedAt: now() } }).state, "applied");
    };
    const resume = () => assert.equal(service.transition({ commandId: randomUUID(), runId, expectedVersion: current().version,
      lifecycle: { state: "queued" } }).state, "applied");
    const cancel = () => service.transition({ commandId: randomUUID(), runId,
      expectedVersion: current().version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now() } });

    if (scenario === "parked" || scenario === "park-before-watch") park();
    if (scenario === "park-before-watch") resume();
    if (scenario !== "park-before-watch" && scenario !== "park-after-watch") clock.advanceWall(1000);
    if (scenario === "removed") {
      assert.throws(() => watcher.change(conversationId, runId, "run", "add", 2),
        error => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_EDIT_REFUSED");
      assert.deepEqual(store.candidates(now(), conversationId), []);
    }
    watcher.change(conversationId, runId, "run", "add", 1);

    const firstTerminalAt = now();
    if (scenario === "park-before-watch") {
      assert.equal(current().lifecycle.state, "queued");
    } else if (scenario === "parked" || scenario === "park-after-watch") {
      if (scenario === "park-after-watch") park();
      resume();
    } else if (scenario === "removed") {
      assert.equal(cancel().state, "applied");
      assert.deepEqual(store.pending(now()), []);
      assert.throws(() => watcher.change(conversationId, runId, "run", "remove", 2),
        error => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_EDIT_REFUSED");
      watcher.change(conversationId, runId, "run", "remove", 1);
      assert.deepEqual(store.pending(now()).map(event => event.state), ["finished"]);
    } else if (scenario === "deleted") {
      const terminal = cancel();
      assert.ok(terminal.state === "applied" && "run" in terminal);
      clock.advanceWall(1000);
      assert.equal(service.delete({ commandId: randomUUID(), runId, expectedVersion: terminal.run.version }).state, "deleted");
    } else if (scenario === "crash-deleted") {
      const claim = runClaim(current()); assert.ok(claim);
      const terminal = service.recoverCrash({ commandId: randomUUID(), runId, expectedVersion: current().version,
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: now() }, lifetime);
      assert.ok(terminal.state === "applied" && "run" in terminal);
      assert.equal(terminal.run.lifecycle.state, "terminal");
      assert.equal(terminal.run.lifecycle.outcome, "failed");
      clock.advanceWall(1000);
      assert.equal(service.delete({ commandId: randomUUID(), runId, expectedVersion: terminal.run.version }).state, "deleted");
    } else if (scenario === "cancelling") {
      assert.equal(cancel().state, "applied");
      assert.equal(current().cancelRequested, true);
      assert.equal(current().lifecycle.state, "running");
    } else {
      const claimed = current(), claim = runClaim(claimed); assert.ok(claim);
      const interrupted = runs.transition({ runId, expectedVersion: claimed.version, now: now(),
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
        lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now() } });
      assert.equal(interrupted.state, "applied");
      assert.equal(service.requeue({ commandId: randomUUID(), runId, expectedVersion: current().version, cause: "recovery" }).state, "applied");
      assert.deepEqual(watcher.view().events, []);
      if (scenario === "recovered") {
        watcher.reconcile();
        assert.equal(watcher.view().events[0]?.title, "Person Lookup #1 ended (interrupted)");
      }
      watcher.change(conversationId, runId, "run", "add");
      assert.equal(cancel().state, "applied");
    }
    watcher.reconcile();
    watcher.reconcile();
    const events = watcher.view().events;
    assert.deepEqual(events.map(event => event.title), scenario === "parked" || scenario === "park-after-watch" ? ["Person Lookup #1 needs you"]
      : scenario === "deleted" || scenario === "removed" ? ["Person Lookup #1 ended (cancelled)"]
        : scenario === "crash-deleted" ? ["Person Lookup #1 failed"]
          : scenario === "cancelling" || scenario === "park-before-watch" ? [] : ["Person Lookup #1 ended (interrupted)", "Person Lookup #1 ended (cancelled)"]);
    if (scenario === "parked" || scenario === "park-after-watch") assert.equal(events[0]?.at, start);
    if (scenario === "deleted" || scenario === "crash-deleted") assert.equal(events[0]?.at, firstTerminalAt);
    if (scenario === "crash-deleted") assert.equal(events[0]?.state, "failed");
    assert.deepEqual(history.conversation(conversationId, now())?.messages.map(message => message.id), events.map(event => event.id));
  } finally {
    await world.cleanup();
  }
});
