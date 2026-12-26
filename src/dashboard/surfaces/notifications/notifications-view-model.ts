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
  personKey?: string;
  readOnlyHistory?: true;
  quiet?: true;
  kind?: NotificationKind;
  count?: number;
  priority?: boolean;
  at?: string;
  gone?: boolean;
  standing?: true;
  event?: Readonly<{ kind: string; text: string }>;
  mode?: "live" | "dry-run";
  first?: true;
}>;
export const noticeTitle = (title: string) => title === "Run completed" ? "Done" : title;
export const itemClearable = (item: NotificationItem) => item.readOnlyHistory !== true && !(item.kind === "command" && item.standing === true);
export const itemSweepable = (item: NotificationItem) => itemClearable(item) && item.standing !== true;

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

export function noticeTime(at: string, nowIso: string): string {
  return shortAge(Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(at)) / 60000)));
}

export type NotificationPinned = Readonly<{ id: string; title: string; detail: string }>;
export type NotificationsState = Readonly<{ state: "ready"; items: readonly NotificationItem[]; pinned: readonly NotificationPinned[] }>
  | Readonly<{ state: "loading"; local?: readonly NotificationItem[] }> | Readonly<{ state: "unavailable"; reason: string; local?: readonly NotificationItem[] }>;
export const listedItems = (state: NotificationsState): readonly NotificationItem[] => state.state === "ready" ? state.items : state.local ?? [];
export function withCommandNotices(state: NotificationsState, notices: readonly NotificationItem[]): NotificationsState {
  if (notices.length === 0) return state;
  return state.state === "ready" ? { ...state, items: [...notices, ...state.items] } : { ...state, local: notices };
}

export function applyNotificationReads(state: NotificationsState, reads: Readonly<Record<string, boolean>>): NotificationsState {
  if (state.state !== "ready") return state;
  return { ...state, items: state.items.map(item => reads[item.id] === undefined || reads[item.id] === item.read ? item : { ...item, read: reads[item.id] }) };
}
