import { serveNotificationList } from "./serve-run-panel.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useInboxWiring, type InboxWiring } from "../../../../src/dashboard/state/inbox-wiring-adapter.js";
import { createDashboardClient, createRowStore, type DashboardClient, type RowStoreWriter, type SubscriptionState } from "../../../../src/dashboard/client/index.js";
import { CommandExecutor, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { NotificationWireSchema, type NotificationWire } from "../../../../src/models/dashboard/notification-wire.js";
import { NotificationTargetSchema, type NotificationTarget } from "../../../../src/models/notifications/notification-target.js";
import { ActorIdSchema, ProjectionCursorSchema } from "../../../../src/rules/identity/ids.js";
import { NotificationPublicationWireSchema, type NotificationArrival, type StreamRow } from "../../../../src/models/dashboard/subscription.js";
import { WireErrorSchema } from "../../../../src/models/dashboard/primitives.js";
import { NotificationCommandRequestSchema, type CommandRequest } from "../../../../src/rules/commands/commands.js";
import { FIXTURE_BOOTSTRAP } from "../../fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_DAY_WIRE } from "../../fixtures/dashboard/fixture-queue.js";
import { loadingWith } from "../../../../src/dashboard/state/async-resource.js";
import type { DashboardDayWire } from "../../../../src/models/dashboard/projection.js";

export const id = "00000000-0000-4000-8000-000000000111", runId = "00000000-0000-4000-8000-000000000222", failureId = "00000000-0000-4000-8000-000000000333";
export const now = "2026-08-03T17:00:00.000Z";
export function row(kind = "storage-degraded", overrides: Record<string, unknown> = {}): NotificationWire {
  const triggers: Record<string, string> = { "run-failed": "failed", "subject-mismatch": "failed", "gate-opened": "gate-waiting", "write-parked": "write-parked", "repeating-failure": "repeating", "storage-degraded": "storage", "verified-done": "verified-done" };
  if (kind === "backfill-gap") return NotificationWireSchema.parse({ kind, notificationId: id, actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), severity: "error", title: "Notification history is incomplete", state: "pinned", occurredAt: now, sourceEvent: { state: "available", kind }, ...overrides });
  return NotificationWireSchema.parse({ kind: "notification", notificationId: id, actorId: "local-operator", channel: kind === "verified-done" ? "inbox" : "ping", count: 1, publicationId: "a".repeat(64), severity: "warning", title: kind === "verified-done" ? "Run completed" : "Notification", state: "unread", readState: "unread", trigger: triggers[kind], revision: 1, occurredAt: now,
    context: { state: "available", subject: "Exact subject", workflow: "Person Lookup" }, sourceEvent: { state: "available", kind },
    link: kind === "storage-degraded" ? { kind: "storage" } : ["run-failed", "subject-mismatch", "repeating-failure"].includes(kind) ? { kind: "failure", runId, failureId } : { kind: "run", runId }, ...overrides });
}
export const commandId = "00000000-0000-4000-8000-000000000444";
export function commandRow(sourceKind: "command-refused" | "command-unknown" | "bulk-incomplete", overrides: Record<string, unknown> = {}): NotificationWire {
  const link = sourceKind === "bulk-incomplete" ? { kind: "bulk-result", bulkCommandId: commandId } : { kind: sourceKind === "command-unknown" ? "recovery" : "command-result", commandId };
  return NotificationWireSchema.parse({ kind: "command", notificationId: id, actorId: "local-operator", channel: "ping", count: 1, publicationId: "c".repeat(64), severity: sourceKind === "command-unknown" ? "error" : "warning", title: "Command notice", summary: "Served summary.", state: "unread", readState: "unread", revision: 1, occurredAt: now, priority: true,
    context: { state: "available", subject: "Exact subject", workflow: "Person Lookup" }, sourceEvent: { state: "available", kind: sourceKind }, link, ...overrides });
}
export function targetOf(notification: NotificationWire, refused = false): NotificationTarget {
  if (refused || notification.kind !== "notification" || notification.link === undefined) return { kind: "refused", reason: "run-unavailable" };
  return NotificationTargetSchema.parse(notification.link.kind === "storage" ? { kind: "storage" } : { ...notification.link, day: "2026-08-03" });
}
export function publication(notification: NotificationWire, n = 1, listed: NotificationWire = notification, target: NotificationTarget = targetOf(notification)): NotificationArrival {
  return { publication: NotificationPublicationWireSchema.parse({ sourceId: String(n).repeat(64), actorId: notification.actorId, durable: "created", notification }), listed, target };
}
export const ERROR = WireErrorSchema.parse({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Relay could not load this.", retryable: true });

type NotificationCommand = ReturnType<typeof NotificationCommandRequestSchema.parse>;
type MembersTarget = Extract<NotificationCommand["target"], { members: unknown }>;
type ListedNotification = Exclude<NotificationWire, { kind: "backfill-gap" }>;
type DayState = DashboardCommandBinding["authority"]["dayState"];

interface FixtureServer {
  rows: readonly NotificationWire[];
  lose: boolean;
  refuseTarget: boolean;
  refuseClear: boolean;
  repeatClear: boolean;
  postWait: Promise<void> | undefined;
  readonly requests: string[];
  readonly commands: CommandRequest[];
}

interface DayFeed {
  served: readonly NotificationWire[];
  rows: readonly NotificationWire[];
  listed: readonly NotificationWire[];
  refreshes: number;
  snapshots: number;
  reloading: boolean;
  connection: SubscriptionState;
  day: { state: "loaded"; value: DashboardDayWire };
  readonly listeners: ((arrival: NotificationArrival) => void)[];
}

let root: Root | undefined;

export async function unmountInboxHarness(): Promise<void> {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
}

export const tick = () => new Promise(resolve => setTimeout(resolve, 0));
export const firstItem = (wiring: InboxWiring) => { assert(wiring.state.state === "ready"); const item = wiring.state.items[0]; assert(item); return item; };
export async function openItem(wiring: InboxWiring, item = firstItem(wiring)): Promise<readonly string[]> {
  const steps: string[] = [];
  await act(async () => {
    wiring.open(item, { current: () => true, ignored: () => { steps.push("ignored"); }, refused: message => { steps.push(message); },
      opened: () => { steps.push("opened"); }, navigate: (_target, opened) => opened() });
    for (let turn = 0; turn < 10; turn += 1) await tick();
  });
  return steps;
}
export const shownIds = (inbox: InboxWiring) => inbox.state.state === "ready" ? inbox.state.items.map(item => item.id) : [];

function targetReply(server: FixtureServer, path: string): Response {
  const linked = server.rows.find(row => row.notificationId === path.split("/").at(-2));
  return Response.json(linked === undefined ? { kind: "refused", reason: "run-unavailable" } : targetOf(linked, server.refuseTarget));
}

function collectionReply(server: FixtureServer, url: string): Response {
  const operation = new URL(url).searchParams.get("operation");
  return Response.json({ actorId: "local-operator",
    members: [...server.rows].sort((a, b) => a.notificationId < b.notificationId ? -1 : 1).map(row => ({ notificationId: row.notificationId, expectedVersion: row.kind === "notification" ? row.revision : 1 })),
    matchingCount: server.rows.filter(row => row.kind === "notification" && (operation === "read" ? row.readState === "unread" : true)).length });
}

function clearReply(server: FixtureServer, command: NotificationCommand, target: MembersTarget): Response {
  const cleared = server.rows.filter(item => item.kind !== "backfill-gap" && target.members.some(member => member.notificationId === item.notificationId && Number(member.expectedVersion) === Number(item.revision)));
  if (server.refuseClear || cleared.length !== target.members.length || cleared.some(item => item.kind === "command" && item.standing === true)) {
    return Response.json({ state: "rejected", commandId: command.commandId, code: "policy-refused", message: "This notice still waits on you." });
  }
  server.rows = server.rows.flatMap(item => !cleared.includes(item) ? [item] : server.repeatClear && item.kind !== "backfill-gap"
    ? [NotificationWireSchema.parse({ ...item, revision: item.revision + 2, readState: "unread", state: "unread" })] : []);
  return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: cleared.map(item => ({ family: "notification", notificationId: item.notificationId })),
    notificationReceipt: { actorId: target.actorId, changes: target.members.map(member => ({ notificationId: member.notificationId, revision: member.expectedVersion + 1 })) } });
}

function readRow(item: ListedNotification): NotificationWire {
  return NotificationWireSchema.parse({ ...item, revision: item.revision + 1, readState: "read", state: "read", ...(item.kind === "command" ? { priority: false } : {}) });
}

function readListedReply(server: FixtureServer, command: NotificationCommand, target: MembersTarget): Response {
  const expected = new Map(target.members.map(member => [String(member.notificationId), Number(member.expectedVersion)]));
  const affected = server.rows.flatMap(item => item.kind !== "backfill-gap" && expected.get(item.notificationId) === Number(item.revision) ? [item] : []);
  if (affected.length !== expected.size) {
    return Response.json({ state: "rejected", commandId: command.commandId, code: "invalid-state", message: "This notice changed." });
  }
  server.rows = server.rows.map(item => item.kind !== "backfill-gap" && affected.includes(item) ? readRow(item) : item);
  if (server.lose) {
    server.lose = false;
    throw new Error("response lost after commit");
  }
  return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: affected.map(item => ({ family: "notification", notificationId: item.notificationId })),
    notificationReceipt: { actorId: target.actorId, changes: affected.map(item => ({ notificationId: item.notificationId, revision: item.revision + 1 })) } });
}

function readReply(server: FixtureServer, command: NotificationCommand): Response {
  assert(command.type === "notification-read" || command.type === "notification-read-all", command.type);
  const target = command.target;
  const affected = server.rows.filter(item => item.kind !== "backfill-gap" && ("members" in target
    ? target.members.some(member => member.notificationId === item.notificationId) && item.readState === "unread"
    : item.notificationId === target.notificationId));
  server.rows = server.rows.map(item => item.kind === "backfill-gap" || !affected.some(row => row.notificationId === item.notificationId) ? item : readRow(item));
  if (server.lose) { server.lose = false; throw new Error("response lost after commit"); }
  return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: affected.map(row => ({ family: "notification", notificationId: row.notificationId })),
    ...(affected.length === 0 ? { noChange: "no-matching-notifications" } : {}),
    notificationReceipt: { actorId: target.actorId, changes: affected.flatMap(row => row.kind !== "backfill-gap" ? [{ notificationId: row.notificationId, revision: row.revision + 1 }] : []) } });
}

async function commandReply(server: FixtureServer, init: RequestInit | undefined): Promise<Response> {
  const body = init?.body; if (typeof body !== "string") throw new Error("command body must be JSON text");
  const command = NotificationCommandRequestSchema.parse(JSON.parse(body)); server.commands.push(command);
  await server.postWait;
  const target = command.target;
  if (command.type === "notification-clear" && "members" in target) return clearReply(server, command, target);
  if (command.type === "notification-read-listed" && "members" in target) return readListedReply(server, command, target);
  return readReply(server, command);
}

async function fixtureFetch(server: FixtureServer, url: string, init: RequestInit | undefined): Promise<Response> {
  const path = new URL(url).pathname; server.requests.push(path);
  if (path.endsWith("/target")) return targetReply(server, path);
  if (path.endsWith("/collection")) return collectionReply(server, url);
  if (path.endsWith("/notifications")) return Response.json(server.rows);
  if (path.endsWith("/commands")) return commandReply(server, init);
  throw new Error(`unexpected ${path}`);
}

function deliverList(store: RowStoreWriter, feed: DayFeed): void {
  if (feed.listed === feed.served) return;
  feed.listed = feed.served;
  serveNotificationList(store, feed.listed);
}

function dayStateOf(store: RowStoreWriter, feed: DayFeed, dayRequest: object): DayState {
  return { rows: store, request: dayRequest,
    get day() { if (feed.rows !== feed.served) { feed.rows = feed.served; feed.day = { state: "loaded", value: { ...FIXTURE_DAY_WIRE, snapshotCursor: ProjectionCursorSchema.parse(`pc:${feed.snapshots += 1}`) } }; } return feed.reloading ? loadingWith({ value: feed.day.value, at: feed.day.value.snapshotCursor }) : feed.day; },
    get connection() { return feed.connection; }, refresh() { feed.refreshes += 1; }, queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: listener => { feed.listeners.push(listener); return () => { feed.listeners.splice(feed.listeners.indexOf(listener), 1); }; } };
}

function Probe({ served, currentBinding, currentClient, sink }: { served: boolean; currentBinding: DashboardCommandBinding; currentClient: DashboardClient; sink: { value?: InboxWiring } }) { sink.value = useInboxWiring({ client: currentClient, enabled: served, binding: currentBinding }); return null; }

type StatusValue = Extract<StreamRow, { model: "notification-status" }>["value"];

interface Mounted {
  readonly client: DashboardClient;
  readonly binding: DashboardCommandBinding;
  readonly feedbacks: string[];
  readonly sink: { value?: InboxWiring };
  readonly render: (served?: boolean, currentBinding?: DashboardCommandBinding, currentClient?: DashboardClient) => Promise<void>;
  readonly status: (value: StatusValue) => Promise<void>;
}

function controls(server: FixtureServer, feed: DayFeed, store: RowStoreWriter, mounted: Mounted) {
  const publishers = () => feed.listeners.map(listener => (arrival: NotificationArrival) => {
    deliverList(store, feed);
    store.applyNotification(arrival.listed);
    listener(arrival);
  });
  return { client: mounted.client, binding: mounted.binding, requests: server.requests, commands: server.commands, get listeners() { return publishers(); }, render: mounted.render, status: mounted.status,
    get refreshes() { return feed.refreshes; }, get value() { assert(mounted.sink.value); return mounted.sink.value; }, feedbacks: mounted.feedbacks,
    failList: () => act(async () => { store.apply([{ model: "notification-list", key: ActorIdSchema.parse("local-operator"), value: { state: "unavailable", error: ERROR } }]); }),
    setRows: (next: readonly NotificationWire[]) => { server.rows = next; feed.served = next; },
    serveDay: (next: readonly NotificationWire[]) => { feed.served = next; }, lose: () => { server.lose = true; }, refuseTarget: () => { server.refuseTarget = true; },
    connect: (next: SubscriptionState["state"]) => { feed.connection = { state: next }; }, reload: (next: boolean) => { feed.reloading = next; },
    refuseClear: () => { server.refuseClear = true; }, repeatClears: () => { server.repeatClear = true; },
    holdCommands: () => { let release = () => {}; server.postWait = new Promise<void>(resolve => { release = resolve; }); return release; } };
}

export async function harness(enabled = true, initiallyFailed = false, statusDelivered = true) {
  const server: FixtureServer = { rows: [row()], lose: false, refuseTarget: false, refuseClear: false, repeatClear: false, postWait: undefined, requests: [], commands: [] };
  const feedbacks: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: (url, init) => fixtureFetch(server, url, init) });
  const epoch = { client, bootstrap: FIXTURE_BOOTSTRAP }, dayRequest = {};
  const store = createRowStore();
  const status = async (value: StatusValue) => {
    await act(async () => { store.apply([{ model: "notification-status", key: ActorIdSchema.parse("local-operator"), value }]); });
  };
  if (enabled && statusDelivered) await status(initiallyFailed ? { state: "unavailable", error: ERROR } : { state: "available", value: { state: "ready", pending: 0 } });
  serveNotificationList(store, server.rows);
  const feed: DayFeed = { served: server.rows, rows: server.rows, listed: server.rows, refreshes: 0, snapshots: 1, reloading: false, connection: { state: "live" }, day: { state: "loaded", value: { ...FIXTURE_DAY_WIRE } }, listeners: [] };
  const scope = { client, authority: epoch, actorId: "local-operator", dayRequest };
  let activeScope: CommandExecutionScope = scope;
  const executor = new CommandExecutor(() => activeScope);
  const binding: DashboardCommandBinding = { executor, scope, feedback: outcome => { feedbacks.push(outcome.kind); }, authority: { epoch, now: () => now, today: "2026-08-03", day: "2026-08-03", catalog: [], selection: { route: { start: false }, workflowId: "" },
    dayState: dayStateOf(store, feed, dayRequest) } };
  const sink: { value?: InboxWiring } = {};
  root = createRoot(document.createElement("div"));
  const render = async (served = enabled, currentBinding = binding, currentClient: DashboardClient = client) => { activeScope = currentBinding.scope; await act(async () => { deliverList(store, feed); root?.render(createElement(Probe, { served, currentBinding, currentClient, sink })); await new Promise(resolve => setTimeout(resolve, 0)); }); };
  await render();
  return controls(server, feed, store, { client, binding, feedbacks, sink, render, status });
}
