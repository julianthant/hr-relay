import type { z } from "zod";
import type { NotificationProjectionSchema, NotificationTriggerEvent } from "./notification-triggers.js";
import { operatorFailureSentence } from "../../models/failures/error-catalog.js";

type NotificationProjection = z.infer<typeof NotificationProjectionSchema>;
type Projection = Omit<NotificationProjection, "dedupeFingerprint">;
type CommandEvent = Extract<NotificationTriggerEvent, { kind: "command-refused" | "command-unknown" | "bulk-incomplete" }>;

function commandProjection(event: CommandEvent): Projection {
  switch (event.kind) {
    case "command-refused":
      return {
        trigger: "command",
        channel: "ping",
        title: "Not done",
        summary: event.outcome === "conflict"
          ? "This changed before Relay got to it, so nothing was done. Check it and try again."
          : "Relay did not do this, so nothing changed.",
        links: [{ kind: "command-result", commandId: event.commandId }],
      };
    case "command-unknown":
      return {
        trigger: "command",
        channel: "ping",
        title: "Result unknown",
        summary: "Relay could not confirm whether this finished. Open it to check before trying again.",
        links: [{ kind: "recovery", commandId: event.commandId }],
      };
    case "bulk-incomplete":
      return {
        trigger: "command",
        channel: "ping",
        title: "Batch not fully done",
        summary: event.summary ?? "Some items in this batch were not done. Open it to see each one.",
        links: [{ kind: "bulk-result", bulkCommandId: event.bulkCommandId }],
      };
  }
}

type ServiceEvent = Extract<NotificationTriggerEvent, { kind: "storage-degraded" | "verified-done" | "operator-confirmed" | "backfill-gap" }>;

function serviceProjection(event: ServiceEvent | CommandEvent): Projection {
  switch (event.kind) {
    case "storage-degraded":
      return {
        trigger: "storage",
        channel: "ping",
        title: `Storage ${event.state} — ${event.concern}`,
        summary: `The ${event.concern} health check reported ${event.state}. Durable state is irreplaceable; resolve before starting new work.`,
        links: [{ kind: "storage", diagnosticFingerprint: event.diagnosticFingerprint }],
      };
    case "verified-done":
      return {
        trigger: "verified-done",
        channel: "inbox",
        title: `Done — ${event.workflowId}`,
        summary: `${event.workflowId} run ${event.runId} completed with every declared completion criterion evidenced.`,
        links: [{ kind: "run", runId: event.runId }],
      };
    case "operator-confirmed":
      return {
        trigger: "operator-confirmed",
        channel: "inbox",
        title: "Write confirmed by the operator",
        summary: "The run completed with a write confirmed by the operator.",
        links: [{ kind: "run", runId: event.runId }],
      };
    case "backfill-gap":
      return {
        trigger: "backfill-gap",
        channel: "ping",
        title: "Notification history is incomplete",
        summary: "The dashboard could not backfill part of the event stream. Resnapshot and reconcile the affected work before relying on dashboard history.",
        links: [],
      };
    default: return commandProjection(event);
  }
}

export function projectEvent(event: NotificationTriggerEvent): Projection {
  switch (event.kind) {
    case "run-failed":
      return {
        trigger: "failed",
        channel: "ping",
        title: `Run failed — ${event.workflowId}`,
        summary: operatorFailureSentence(event.code),
        links: [{ kind: "failure", failureId: event.failureId, runId: event.runId }],
      };
    case "subject-mismatch":
      return {
        trigger: "failed",
        channel: "ping",
        title: `Subject mismatch — ${event.workflowId}`,
        summary: `${event.workflowId} run ${event.runId} observed a different subject than it bound. Nothing was submitted; confirm the person before retrying.`,
        links: [{ kind: "failure", failureId: event.failureId, runId: event.runId }],
      };
    case "gate-opened":
      return {
        trigger: "gate-waiting",
        channel: "ping",
        title: `Needs you — ${event.workflowId}`,
        summary: `${event.workflowId} run ${event.runId} is waiting at gate "${event.gateId}".`,
        links: [{ kind: "run", runId: event.runId }],
      };
    case "write-parked":
      return {
        trigger: "write-parked",
        channel: "ping",
        title: `Write parked — ${event.workflowId}`,
        summary: `${event.workflowId} run ${event.runId} has an unknown write outcome on intent ${event.writeIntentId}. It needs typed proof or a confirmed absence before it can move.`,
        links: [{ kind: "run", runId: event.runId }],
      };
    case "repeating-failure":
      return {
        trigger: "repeating",
        channel: "ping",
        title: "Repeating failure crossed its threshold",
        summary: `Failure fingerprint ${event.failureFingerprint} has now occurred ${String(event.occurrences)} times against a threshold of ${String(event.threshold)}.`,
        links: [{ kind: "failure", failureId: event.failureId, runId: event.runId }],
      };
    default: return serviceProjection(event);
  }
}

export function eventIdentity(event: NotificationTriggerEvent): Record<string, string> {
  switch (event.kind) {
    case "run-failed":
    case "subject-mismatch":
      return { kind: event.kind, runId: event.runId, failureFingerprint: event.failureFingerprint };
    case "gate-opened":
      return { kind: event.kind, runId: event.runId, gateId: event.gateId };
    case "write-parked":
      return { kind: event.kind, runId: event.runId, writeIntentId: event.writeIntentId };
    case "repeating-failure":
      return { kind: event.kind, failureFingerprint: event.failureFingerprint };
    case "storage-degraded":
      return { kind: event.kind, concern: event.concern, diagnosticFingerprint: event.diagnosticFingerprint };
    case "verified-done":
    case "operator-confirmed":
      return { kind: event.kind, runId: event.runId };
    case "backfill-gap":
      return {
        kind: event.kind,
        detector: event.detector,
        topic: event.topic,
        requestedCursor: event.requestedCursor,
        projectionGeneration: String(event.projectionGeneration),
      };
    case "command-refused":
    case "command-unknown":
      return { kind: event.kind, commandId: event.commandId };
    case "bulk-incomplete":
      return { kind: event.kind, bulkCommandId: event.bulkCommandId };
  }
}
