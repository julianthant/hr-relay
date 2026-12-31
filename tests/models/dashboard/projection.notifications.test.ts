import assert from "node:assert/strict";
import { it } from "vitest";
import { notificationSourceEventOf, notificationTitle, notificationWireOf } from "../../../src/models/dashboard/notification-wire.js";
import { NotificationRecordSchema, NotificationTriggerSchema, type NotificationRecord } from "../../../src/models/notifications/notifications.js";
import { NotificationTriggerEventSchema, projectNotificationTrigger } from "../../../src/rules/notifications/notification-triggers.js";

const notificationId = "77777777-7777-4777-8777-777777777777";
const actorId = "local-operator";
const occurredAt = "2026-07-31T17:00:00.000Z";
const updatedAt = "2026-07-31T17:01:00.000Z";
const runId = "22222222-2222-4222-8222-222222222222";
const failureId = "33333333-3333-4333-8333-333333333333";
const commandId = "44444444-4444-4444-8444-444444444444";
const run = { runId, workflowId: "person-lookup" };
const failure = { ...run, failureId, failureFingerprint: "a".repeat(64) };
const runLink = { kind: "run", runId };
const failureLink = { kind: "failure", runId, failureId };
const summary = "The operation stopped. Review the result.";
const unavailable = { state: "unavailable" };

const titles = {
  failed: "Run failed",
  "gate-waiting": "Run waiting",
  "write-parked": "Write parked",
  repeating: "Repeating failure",
  storage: "Storage needs attention",
  "verified-done": "Verified completion",
  "operator-confirmed": "Write confirmed by the operator",
  "backfill-gap": "Notification history is incomplete",
  command: "Command needs attention",
} satisfies Record<NotificationRecord["trigger"], string>;

function recordFor(event: unknown) {
  return NotificationRecordSchema.parse({
    ...projectNotificationTrigger(event),
    notificationId,
    actorId,
    summary,
    status: "unread",
    snooze: { state: "not-snoozed" },
    version: 3,
    count: 1,
    lastSeenAt: occurredAt,
    createdAt: "2026-07-31T16:59:00.000Z",
    updatedAt,
  });
}

const active = { state: "unread", readState: "unread", revision: 3, context: unavailable, summary };
const standard = { ...active, kind: "notification", channel: "ping" };
const failed = {
  ...standard, trigger: "failed", severity: "error", title: titles.failed, summary: "The operation stopped.", link: failureLink,
};
const command = { ...active, kind: "command", channel: "ping", priority: true };
const gateOpened = { kind: "gate-opened", ...run, gateId: "confirm-subject" };
const writeParked = { kind: "write-parked", ...run, writeIntentId: "55555555-5555-4555-8555-555555555555" };

const cases = [
  {
    event: { kind: "run-failed", ...failure, code: "SUBJECT_MISMATCH" },
    wire: failed,
  },
  {
    event: { kind: "subject-mismatch", ...failure },
    wire: failed,
  },
  {
    event: gateOpened,
    wire: { ...standard, trigger: "gate-waiting", severity: "warning", title: titles["gate-waiting"], link: runLink },
  },
  {
    event: writeParked,
    wire: { ...standard, trigger: "write-parked", severity: "error", title: titles["write-parked"], link: runLink },
  },
  {
    event: { kind: "repeating-failure", ...failure, occurrences: 3, threshold: 2 },
    wire: { ...standard, trigger: "repeating", severity: "warning", title: titles.repeating, link: failureLink },
  },
  {
    event: { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "b".repeat(64) },
    wire: { ...standard, trigger: "storage", severity: "warning", title: titles.storage, link: { kind: "storage" } },
  },
  {
    event: { kind: "verified-done", ...run },
    wire: { ...standard, trigger: "verified-done", channel: "inbox", severity: "info", title: titles["verified-done"], link: runLink },
  },
  {
    event: { kind: "operator-confirmed", ...run },
    wire: { ...standard, trigger: "operator-confirmed", channel: "inbox", severity: "info", title: titles["operator-confirmed"], link: runLink },
  },
  {
    event: {
      kind: "backfill-gap", detector: "server-resume", reason: "cursor-expired", topic: "dashboard-day",
      requestedCursor: "pc:4", currentCursor: "pc:12", projectionGeneration: 3,
    },
    wire: { kind: "backfill-gap", channel: "ping", severity: "error", title: titles["backfill-gap"], state: "pinned" },
  },
  {
    event: { kind: "command-refused", commandId, outcome: "rejected" },
    wire: { ...command, severity: "warning", title: "Not done", link: { kind: "command-result", commandId } },
  },
  {
    event: { kind: "command-unknown", commandId },
    wire: { ...command, severity: "error", title: "Result unknown", link: { kind: "recovery", commandId } },
  },
  {
    event: { kind: "bulk-incomplete", bulkCommandId: commandId },
    wire: { ...command, severity: "warning", title: "Batch not fully done", link: { kind: "bulk-result", bulkCommandId: commandId } },
  },
];

it("covers every notification source event kind", () => {
  assert.deepEqual(
    cases.map(({ event }) => event.kind).sort(),
    NotificationTriggerEventSchema.options.map(({ shape }) => shape.kind.value).sort(),
  );
});

it.each(NotificationTriggerSchema.options)("titles the %s trigger", trigger => {
  assert.equal(notificationTitle(trigger), titles[trigger]);
});

it.each(cases)("derives the notification wire for $event.kind", ({ event, wire }) => {
  const record = recordFor(event);
  const expectedSource = { state: "available", kind: event.kind };
  const source = notificationSourceEventOf(record, { notificationId, actorId, adopted: false, event });

  assert.deepEqual(source, expectedSource);
  assert.deepEqual(notificationWireOf(record, Date.parse(updatedAt), { sourceEvent: source }), {
    ...wire,
    notificationId,
    actorId,
    count: 1,
    publicationId: "884926bc73b2ee67b639aeab1c2ca18bb77f295027642c812516aed141fc8bdc",
    occurredAt,
    sourceEvent: expectedSource,
  });
});

it("labels absent source evidence as unavailable and refuses evidence for another owner or row", () => {
  const record = recordFor(gateOpened);
  const source = { notificationId, actorId, adopted: false, event: gateOpened };

  assert.deepEqual(notificationSourceEventOf(record), unavailable);
  for (const invalid of [{ ...source, actorId: "another-operator" }, { ...source, notificationId: runId }, { ...source, adopted: true }]) {
    assert.throws(() => notificationSourceEventOf(record, invalid), { message: "NOTIFICATION_PUBLICATION_OWNER_MISMATCH" });
  }
  for (const event of [writeParked, { ...gateOpened, gateId: "confirm-write" }]) {
    assert.throws(() => notificationSourceEventOf(record, { ...source, event }), { message: "NOTIFICATION_PUBLICATION_ROW_MISMATCH" });
  }
});
