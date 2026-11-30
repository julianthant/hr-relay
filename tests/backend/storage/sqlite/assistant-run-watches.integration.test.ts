import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { createAssistantRunWatcher } from "../../../../src/backend/assistant/run-watcher.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AssistantRunWatchEventSchema } from "../../../../src/models/dashboard/assistant.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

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
      watches.observe(event);
      watches.observe({ ...event, id: randomUUID() });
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
