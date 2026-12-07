import type { NotificationTarget } from "../../../models/notifications/notification-target.js";

export type NotificationKind = "storage" | "chatgpt" | "run" | "command";
export type NotificationDestination = NotificationTarget
  | Readonly<{ kind: "preview-run"; runId: string; day: string; records: boolean }>
  | Readonly<{ kind: "settings"; section: "general"; target?: "chatgpt.account" }>
  | Readonly<{ kind: "local-command-result"; id: string }>
  | Readonly<{ kind: "local-bulk-result" }>
  | Readonly<{ kind: "none" }>;
export type NotificationItem = Readonly<{
  id: string; title: string; subject: string; workflow: string; detail: string;
  tone: "danger" | "warning" | "positive" | "info"; age: string;
  read: boolean; action: string; destination: NotificationDestination;
  readOnlyHistory?: true;
  /** Lists in the bell without a toast: it adds to a failure already announced. */
  quiet?: true;
  kind?: NotificationKind;
  /** Repeats folded into this notice; shown only above one. */
  count?: number;
  /** Priority: still needs the operator. Everything else lists under Earlier. */
  priority?: boolean;
  /** When it happened; the shown age ticks from it. Without it the age stays as served. */
  at?: string;
  /** The run or failure it pointed at was deleted: the item says so and opens nothing. */
  gone?: boolean;
  /** Still waiting on the operator (an open gate, a parked write, a storage problem): it cannot be cleared until handled. */
  standing?: true;
}>;
/** Whether the person can clear the item now: not while it still waits on them, and never a read-only history notice. */
export const itemClearable = (item: NotificationItem) => (item.standing !== true || item.kind === "storage") && item.readOnlyHistory !== true;

/** Whole minutes, hours, then days since `at`. */
export function notificationAge(at: string, nowIso: string): string {
  const elapsed = Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(at)) / 60000));
  return elapsed < 1 ? "Just now" : elapsed < 60 ? `${elapsed} min ago` : elapsed < 1440 ? `${Math.floor(elapsed / 60)} hr ago` : `${Math.floor(elapsed / 1440)} days ago`;
}
export type NotificationPinned = Readonly<{ id: string; title: string; detail: string }>;
export type NotificationsState = Readonly<{ state: "ready"; items: readonly NotificationItem[]; pinned: readonly NotificationPinned[] }>
  | Readonly<{ state: "loading" }> | Readonly<{ state: "unavailable"; reason: string }>;
export type NotificationControl = "read" | "unread";
/** Commands whose outcome is unknown or refused stay Priority until the operator opens them. */
export function withCommandNotices(state: NotificationsState, notices: readonly NotificationItem[]): NotificationsState {
  if (notices.length === 0) return state;
  return state.state === "ready" ? { ...state, items: [...notices, ...state.items] } : { state: "ready", items: notices, pinned: [] };
}

export function applyNotificationReads(state: NotificationsState, reads: Readonly<Record<string, boolean>>): NotificationsState {
  if (state.state !== "ready") return state;
  return { ...state, items: state.items.map(item => reads[item.id] === undefined || reads[item.id] === item.read ? item : { ...item, read: reads[item.id] }) };
}
