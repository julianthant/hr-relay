import { ERROR_CATALOG, shortFailureText } from "../../models/failures/error-catalog.js";
import type { NotificationTriggerEvent } from "../../rules/notifications/notification-triggers.js";
import type { NotificationItem } from "../surfaces/notifications/notifications-view-model.js";

export type RunModes = ReadonlyMap<string, NonNullable<NotificationItem["mode"]>>;
type EventKind = NotificationTriggerEvent["kind"];

const eventKinds = (...kinds: readonly EventKind[]): ReadonlySet<string> => new Set(kinds);
const EVENT_TEXT: ReadonlyMap<string, string> = new Map<EventKind, string>([
  ["gate-opened", "Waiting for review"], ["write-parked", "Save not confirmed"], ["verified-done", "Completed and verified"],
]);
const TOLD_BY_DETAIL = eventKinds("run-failed", "subject-mismatch", "repeating-failure", "storage-degraded");
const NEEDS_ANSWER = eventKinds("gate-opened", "write-parked", "command-unknown");
const SIGN_IN_FAILURES: ReadonlySet<string> = new Set(Object.entries(ERROR_CATALOG)
  .filter(([code]) => code.endsWith("_SIGN_IN_FAILED")).map(([, entry]) => shortFailureText(entry.text)));

export function noticeEvent(kind: string, detail: string): Pick<NotificationItem, "event" | "first"> {
  const text = EVENT_TEXT.get(kind) ?? (TOLD_BY_DETAIL.has(kind) ? detail.replace(/\.$/u, "") : "");
  const first = NEEDS_ANSWER.has(kind) || kind === "run-failed" && SIGN_IN_FAILURES.has(detail);
  return { ...(text === "" ? {} : { event: { kind, text } }), ...(first ? { first: true as const } : {}) };
}
