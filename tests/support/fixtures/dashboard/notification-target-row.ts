import type { NotificationDestination } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { NotificationWireSchema } from "../../../../src/models/dashboard/notification-wire.js";
import { FIXTURE_IDS } from "./fixture-queue.js";

type Destination = Extract<NotificationDestination, { kind: "run" | "failure" | "command-result" | "bulk-result" }>;

export function notificationTargetRow(target: Destination, mixed: boolean, linkRunId: string | undefined) {
  const common = { notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64),
    readState: "unread", state: "unread", occurredAt: "2026-08-03T17:00:00Z", revision: 1 };
  const waiting = target.kind === "run" && target.runId === FIXTURE_IDS.openGateRun;
  return NotificationWireSchema.parse(target.kind === "bulk-result"
    ? { ...common, kind: "command", priority: true, severity: "warning",
      title: "Retry: partial result", summary: "1 applied",
      context: { state: "not-applicable" },
      sourceEvent: { state: "available", kind: "bulk-incomplete" },
      link: { kind: "bulk-result", bulkCommandId: target.bulkCommandId } }
    : target.kind === "command-result"
    ? { ...common, kind: "command", priority: true, severity: "error",
      title: "Cancel run: rejected", summary: "The run already finished.",
      context: { state: "not-applicable" },
      sourceEvent: { state: "available", kind: "command-refused" },
      link: { kind: "command-result", commandId: target.commandId } }
    : { ...common, kind: "notification", trigger: waiting ? "gate-waiting" : "failed", severity: waiting ? "warning" : "error",
      title: waiting ? "Run waiting" : "Run failed",
      context: { state: "available", subject: "Canonical history", workflow: mixed ? "Separations" : "Person Lookup" },
      sourceEvent: { state: "available", kind: waiting ? "gate-opened" : "run-failed" },
      link: target.kind === "failure" ? { kind: "failure", runId: target.runId, failureId: target.failureId } : { kind: "run", runId: linkRunId ?? target.runId } });
}
