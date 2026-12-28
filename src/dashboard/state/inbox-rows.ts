import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import type { NotificationWire } from "../../models/dashboard/notification-wire.js";
import { ERROR_CATALOG, createErrorCatalogFailure, formatErrorCatalogFailure, shortFailureText } from "../../models/failures/error-catalog.js";
import type { NotificationTarget } from "../../models/notifications/notification-target.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { NotificationTriggerEvent } from "../../rules/notifications/notification-triggers.js";
import { notificationAge, type NotificationItem, type NotificationsState } from "../surfaces/notifications/notifications-view-model.js";
import { noticeEvent, type RunModes } from "./notice-events.js";
import { storageNoticeDetail } from "./storage-notice-text.js";

const policies = {
  "run-failed": { trigger: "failed", tone: "danger", detail: "Review the failed run before continuing." },
  "subject-mismatch": { trigger: "failed", tone: "danger", detail: "The subject identity did not match." },
  "gate-opened": { trigger: "gate-waiting", tone: "warning", detail: "This run is waiting for your review." },
  "write-parked": { trigger: "write-parked", tone: "warning", detail: "A write is parked." },
  "repeating-failure": { trigger: "repeating", tone: "danger", detail: "This failure keeps repeating." },
  "storage-degraded": { trigger: "storage", tone: "warning", detail: "Relay could not save everything." },
  "operator-confirmed": { trigger: "operator-confirmed", tone: "positive", detail: "The operator confirmed this write." },
  "verified-done": { trigger: "verified-done", tone: "positive", detail: "Done." },
  "command-refused": { trigger: "command", tone: "warning", detail: "Relay did not do this, so nothing changed." },
  "command-unknown": { trigger: "command", tone: "danger", detail: "Relay could not confirm whether this finished. Open it to check before trying again." },
  "bulk-incomplete": { trigger: "command", tone: "warning", detail: "Some items in this batch were not done. Open it to see each one." },
} as const satisfies Readonly<Record<Exclude<NotificationTriggerEvent["kind"], "backfill-gap">, { trigger: string; tone: NotificationItem["tone"]; detail: string }>>;

export const inboxMessage = (code: "DASHBOARD_READ_FAILED" | "NOTIFICATION_SOURCE_UNAVAILABLE" | "NOTIFICATION_OBSERVATION_FAILED" | "NOTIFICATION_COMMAND_PENDING" | "NOTIFICATION_TARGET_UNAVAILABLE" | "NOTIFICATION_REFRESH_PENDING") => formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
export function notificationPolicy(row: NotificationWire) {
  if (row.kind === "backfill-gap") return undefined;
  const source = row.sourceEvent;
  const policy = source?.state === "available" ? Object.entries(policies).find(([kind]) => kind === source.kind)?.[1] : undefined;
  const trigger = row.kind === "command" ? "command" : row.trigger;
  return policy?.trigger === trigger ? policy : undefined;
}

export type ListedRow = Exclude<NotificationWire, { kind: "backfill-gap" }>;
type CommandLink = Extract<NotificationWire, { kind: "command" }>["link"];
type RunLink = Extract<NotificationWire, { kind: "notification" }>["link"];

function commandTargetMatches(link: CommandLink, target: NotificationTarget): boolean {
  switch (target.kind) {
    case "recovery": return link.kind === "recovery" && link.commandId === target.commandId;
    case "command-result": return (link.kind === "command-result" || link.kind === "recovery") && link.commandId === target.commandId;
    case "bulk-result": return link.kind === "bulk-result" && link.bulkCommandId === target.bulkCommandId;
    default: return false;
  }
}

function runTargetMatches(link: RunLink, target: NotificationTarget): boolean {
  if (link === undefined) return false;
  switch (target.kind) {
    case "storage": return link.kind === "storage";
    case "failure": return link.kind === "failure" && link.runId === target.runId && link.failureId === target.failureId;
    case "run": return target.linkedRunId === undefined ? link.kind === "run" && link.runId === target.runId
      : (link.kind === "run" || link.kind === "failure") && link.runId === target.linkedRunId;
    default: return false;
  }
}

export function notificationTargetMatches(row: NotificationWire, target: NotificationTarget): boolean {
  if (row.kind === "command") return commandTargetMatches(row.link, target);
  return row.kind === "notification" && runTargetMatches(row.link, target);
}

const FAILURE_TEXTS: ReadonlySet<string> = new Set(Object.values(ERROR_CATALOG).map(entry => shortFailureText(entry.text)));

function notificationDetail(row: ListedRow): string | undefined {
  if (row.kind === "command") return row.summary;
  const source = row.sourceEvent;
  if (row.summary !== undefined && (source?.state === "available" ? source.kind === "run-failed"
    : row.trigger === "failed" && FAILURE_TEXTS.has(row.summary))) return row.summary;
  return storageNoticeDetail(row.context) ?? notificationPolicy(row)?.detail;
}

const linkedRun = (row: ListedRow) => row.kind === "notification" && row.link !== undefined && "runId" in row.link ? row.link.runId : undefined;
const repeatingNotice = (row: ListedRow) => row.kind === "notification" && row.trigger === "repeating";
const historyKey = (row: ListedRow, key: string) => row.readOnlyHistory === true ? `history\u0000${key}` : key;

export const NO_MODES: RunModes = new Map();

function runMode(row: ListedRow, modes: RunModes): NotificationItem["mode"] {
  const run = linkedRun(row);
  if (run === undefined || row.kind !== "notification") return undefined;
  return row.trigger === "verified-done" || row.trigger === "operator-confirmed" ? "live" : modes.get(run);
}

function namedSubject({ context }: ListedRow): string {
  return context.state === "available" && context.subject !== context.workflow ? context.subject : "";
}

function foldKey(row: ListedRow, modes: RunModes): string | undefined {
  if (row.kind !== "notification" || row.link === undefined) return undefined;
  if (row.link.kind === "storage") return `${row.trigger}\u0000${row.title}\u0000storage`;
  if (row.trigger === "failed" && row.context.state === "available" && row.context.workflow !== UNAVAILABLE_WORKFLOW_LABEL
    && (namedSubject(row) !== "" || row.personKey !== undefined)) {
    return ["failed", row.title, row.context.workflow, namedSubject(row), row.personKey ?? "", runMode(row, modes) ?? "", notificationDetail(row) ?? ""].join("\u0000");
  }
  return `${row.trigger}\u0000${row.title}\u0000${row.link.runId}`;
}

function failureFolds(rows: readonly ListedRow[], modes: RunModes): ReadonlyMap<string, string> {
  const failures = new Map<string, string>();
  for (const row of rows) {
    const run = linkedRun(row), key = foldKey(row, modes);
    if (run !== undefined && key !== undefined && row.kind === "notification" && row.trigger === "failed") failures.set(historyKey(row, run), key);
  }
  return failures;
}

function groupKey(row: ListedRow, failures: ReadonlyMap<string, string>, modes: RunModes): string | undefined {
  const run = linkedRun(row);
  const fold = (repeatingNotice(row) && run !== undefined ? failures.get(historyKey(row, run)) : undefined) ?? foldKey(row, modes);
  return fold === undefined ? undefined : historyKey(row, fold);
}

export function foldRows(served: readonly NotificationWire[], modes: RunModes = NO_MODES): readonly (readonly ListedRow[])[] {
  const rows = served.flatMap(row => row.kind === "backfill-gap" ? [] : [row]);
  const failures = failureFolds(rows, modes);
  const byKey = new Map<string, ListedRow[]>(), groups: ListedRow[][] = [];
  for (const row of rows.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))) {
    const key = groupKey(row, failures, modes);
    const group = key === undefined ? undefined : byKey.get(key);
    if (group === undefined) {
      const made = [row];
      if (key !== undefined) byKey.set(key, made);
      groups.push(made);
    } else if (repeatingNotice(group[0]) && !repeatingNotice(row)) group.unshift(row);
    else group.push(row);
  }
  return groups;
}

const SEVERITY_TONE: Readonly<Partial<Record<string, NotificationItem["tone"]>>> = { error: "danger", warning: "warning" };

function notificationContext(row: ListedRow): Pick<NotificationItem, "subject" | "workflow"> {
  return { subject: namedSubject(row), workflow: "workflow" in row.context ? row.context.workflow : "" };
}

function notificationOrigin(row: ListedRow, urgent: boolean): Pick<NotificationItem, "kind" | "priority" | "action"> {
  if (row.kind === "command") return { kind: "command", priority: row.priority, action: "Open" };
  return row.link?.kind === "storage" ? { kind: "storage", priority: urgent, action: "" } : { kind: "run", priority: urgent, action: "Open log" };
}

const knownEvent = (row: ListedRow, detail: string) =>
  notificationPolicy(row) !== undefined && row.sourceEvent?.state === "available" ? noticeEvent(row.sourceEvent.kind, detail) : {};

export const noticeTargetKey = (row: ListedRow) =>
  canonicalJsonStringify([row.actorId, row.kind, row.readOnlyHistory === true, row.link ?? null]);

export function notificationItem(row: ListedRow, nowIso: string, modes: RunModes = NO_MODES): NotificationItem {
  const detail = notificationDetail(row) ?? "", mode = runMode(row, modes);
  const tone = notificationPolicy(row)?.tone ?? SEVERITY_TONE[row.severity] ?? "info";
  return { id: row.notificationId, targetKey: noticeTargetKey(row), title: row.title, tone,
    ...notificationOrigin(row, tone === "danger" || tone === "warning"), ...notificationContext(row),
    detail, ...knownEvent(row, detail),
    ...(mode === undefined ? {} : { mode }),
    ...(row.kind === "notification" && row.personKey !== undefined ? { personKey: row.personKey } : {}),
    ...(row.kind === "notification" && row.count > 1 ? { count: row.count } : {}),
    age: notificationAge(row.occurredAt, nowIso), at: row.occurredAt,
    ...(row.readOnlyHistory === true ? { readOnlyHistory: true } : {}),
    ...(repeatingNotice(row) ? { quiet: true as const } : {}),
    read: row.readState === "read", destination: { kind: "refused", reason: "target-unavailable" } };
}

const clearedRow = (row: NotificationWire, cleared: ReadonlyMap<string, number>) => {
  const at = cleared.get(row.notificationId);
  return at !== undefined && row.kind !== "backfill-gap" && row.revision <= at;
};
export const shownRows = (rows: readonly NotificationWire[], cleared: ReadonlyMap<string, number> = new Map()) => rows.filter(row => !clearedRow(row, cleared));

export function inboxProjection(
  groups: ReturnType<typeof foldRows>,
  nowIso: string,
  { gone, modes }: Readonly<{ gone?: ReadonlySet<string> | undefined; modes?: RunModes }> = {},
): { state: NotificationsState } {
  const items = groups.map((group): NotificationItem => {
    const shown = notificationItem(group[0], nowIso, modes);
    const counted = group.filter(row => row === group[0] || !repeatingNotice(row)).reduce((sum, row) => sum + (row.kind === "notification" ? row.count : 1), 0);
    return { ...shown, read: group.every(row => row.readState === "read"), ...(counted > 1 ? { count: counted } : {}), ...(group.some(row => gone?.has(row.notificationId)) ? { gone: true } : {}),
      ...(group.some(row => row.standing === true) ? { standing: true as const } : {}) };
  });
  return { state: { state: "ready", items, pinned: [] } };
}
