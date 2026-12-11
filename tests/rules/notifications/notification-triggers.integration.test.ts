import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema, deriveNotificationDedupeFingerprint, projectNotificationTrigger } from "../../../src/rules/notifications/notification-triggers.js";

const GAP = {
  kind: "backfill-gap",
  detector: "server-resume",
  reason: "cursor-expired",
  topic: "dashboard-day",
  requestedCursor: "pc:4",
  currentCursor: "pc:12",
  projectionGeneration: 3,
} as const;

const REPEATING = {
  kind: "repeating-failure",
  runId: "11111111-1111-4111-8111-111111111111",
  workflowId: "person-lookup",
  failureId: "22222222-2222-4222-8222-222222222222",
  failureFingerprint: "a".repeat(64),
  occurrences: 3,
  threshold: 2,
} as const;

describe("storage health concerns", () => {
  it("keeps the five remaining concerns and refuses a retired integrity concern", () => {
    assert.deepEqual(StorageHealthConcernSchema.options, ["disk-space", "wal-growth", "backup", "outbox-stalled", "lease-stalled"]);
    assert.equal(StorageHealthConcernSchema.safeParse("integrity-check").success, false);
  });
});

describe("repeating failure identity", () => {
  it("keeps one identity when another run hits the same failure", () => {
    const first = deriveNotificationDedupeFingerprint(REPEATING);
    const otherRun = deriveNotificationDedupeFingerprint({
      ...REPEATING,
      runId: "33333333-3333-4333-8333-333333333333",
      failureId: "44444444-4444-4444-8444-444444444444",
    });
    assert.equal(otherRun, first);
  });
});

describe("backfill-gap notification", () => {
  it("projects closed cursor evidence to one linkless pinned trigger", () => {
    const event = NotificationTriggerEventSchema.parse(GAP);

    const projection = projectNotificationTrigger(event);

    assert.equal(projection.trigger, "backfill-gap");
    assert.equal(projection.channel, "ping");
    assert.deepEqual(projection.links, []);
    assert.equal(projection.title, "Notification history is incomplete");
  });

  it("refuses timeout guesses and free text at the gap-event boundary", () => {
    assert.equal(
      NotificationTriggerEventSchema.safeParse({ ...GAP, reason: "timeout" }).success,
      false,
    );
    assert.equal(
      NotificationTriggerEventSchema.safeParse({ ...GAP, detail: "subject 12345678" }).success,
      false,
    );
    assert.equal(
      NotificationTriggerEventSchema.safeParse({ ...GAP, requestedCursor: GAP.currentCursor }).success,
      false,
    );
  });

  it("keeps one identity when the retained snapshot boundary later ages into cursor expiry", () => {
    const atBoundary = deriveNotificationDedupeFingerprint({ ...GAP, reason: "snapshot-boundary" });
    const afterRetentionAged = deriveNotificationDedupeFingerprint({ ...GAP, reason: "cursor-expired" });

    assert.equal(afterRetentionAged, atBoundary);
  });
});
