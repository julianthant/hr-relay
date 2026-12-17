import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createNotificationInboxTestWorld } from "../../../support/helpers/backend/notification-inbox-world.js";

const world = createNotificationInboxTestWorld();
afterEach(world._afterEachFixture0);

it("validates all owners once across distinct publications and discards rolled-back source lookups", async () => {
  const { database } = await world.harness();
  const inbox = createNotificationInbox({ authority: database, actorId: world.ACTOR, clock: manualClock(new Date(NOW)), ids: sequentialIdFactory("a") });
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    for (const digit of "abcdef") {
      const event = { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: digit.repeat(64) };
      expect((await inbox.publish(event)).durable).toBe("created");
      expect((await inbox.publish(event)).durable).toBe("existing");
    }
    expect(sql.mock.calls.filter(([query]) => /publications_json FROM notifications ORDER BY/iu.test(query))).toHaveLength(1);
  } finally { sql.mockRestore(); }

  const [first] = database.authority.notificationPublications.list();
  const extra = { ...first, sourceId: "1".repeat(64) };
  database.withAuthorityTransaction(({ notificationPublications }) => {
    expect(() => database.withAuthorityTransaction(() => {
      notificationPublications.create(extra);
      expect(notificationPublications.get(extra.sourceId)).toEqual(extra);
      throw new Error("undo publication");
    })).toThrow("undo publication");
    expect(notificationPublications.get(extra.sourceId)).toBeUndefined();
    expect(notificationPublications.get(first.sourceId)).toEqual(first);
  });
  expect(() => database.withAuthorityTransaction(({ notificationPublications }) => {
    notificationPublications.create(extra);
    expect(notificationPublications.get(extra.sourceId)).toEqual(extra);
    throw new Error("undo batch");
  })).toThrow("undo batch");
  database.withAuthorityTransaction(({ notificationPublications }) => {
    expect(notificationPublications.get(extra.sourceId)).toBeUndefined();
  });
});
