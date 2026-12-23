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
  targetKey?: string;
  readOnlyHistory?: true;
  quiet?: true;
  kind?: NotificationKind;
  count?: number;
  priority?: boolean;
  at?: string;
  gone?: boolean;
  standing?: true;
}>;
export const itemClearable = (item: NotificationItem) => item.readOnlyHistory !== true && !(item.kind === "command" && item.standing === true);
export const itemSweepable = (item: NotificationItem) => itemClearable(item) && item.standing !== true;

const BARE_ID = /^\d+$/;
export function notificationLead(item: NotificationItem): Readonly<{ lead: string; parts: readonly string[] }> {
  const named = (item.kind === "run" || item.kind === "command") && item.subject !== "";
  const idOnly = named && BARE_ID.test(item.subject) && item.workflow !== "";
  const lead = idOnly ? item.workflow : named ? item.subject : item.title;
  const parts = idOnly ? [`ID ${item.subject}`] : [item.workflow];
  return { lead, parts: [...parts, item.gone ? "This run was deleted." : item.detail].filter(part => part !== "") };
}

export function notificationAge(at: string, nowIso: string): string {
  const elapsed = Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(at)) / 60000));
  if (elapsed < 1) return "Just now";
  if (elapsed < 60) return `${elapsed} min ago`;
  if (elapsed < 1440) return `${Math.floor(elapsed / 60)} hr ago`;
  const days = Math.floor(elapsed / 1440);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

export function shortAge(minutes: number): string {
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
export type NotificationPinned = Readonly<{ id: string; title: string; detail: string }>;
export type NotificationsState = Readonly<{ state: "ready"; items: readonly NotificationItem[]; pinned: readonly NotificationPinned[] }>
  | Readonly<{ state: "loading" }> | Readonly<{ state: "unavailable"; reason: string }>;
export type NotificationControl = "read" | "unread";
export function withCommandNotices(state: NotificationsState, notices: readonly NotificationItem[]): NotificationsState {
  if (notices.length === 0) return state;
  return state.state === "ready" ? { ...state, items: [...notices, ...state.items] } : { state: "ready", items: notices, pinned: [] };
}

export function applyNotificationReads(state: NotificationsState, reads: Readonly<Record<string, boolean>>): NotificationsState {
  if (state.state !== "ready") return state;
  return { ...state, items: state.items.map(item => reads[item.id] === undefined || reads[item.id] === item.read ? item : { ...item, read: reads[item.id] }) };
}
