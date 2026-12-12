import { z } from "zod";
import { readStoredNotificationSummary } from "../../../runs/queries/stored-run-read.js";
import { NotificationTargetSchema } from "../../../../models/notifications/notification-target.js";
import type { ModelEntities } from "../../../storage/sqlite/read-model/model-entities.js";
import type { NotificationView } from "../../../storage/sqlite/read-model/model-replica.js";
import { notificationCandidates, updateNotificationIndex } from "../../../runs/projections/read-model/notification-view.js";
import { isDeepStrictEqual } from "node:util";
import { notificationStream } from "./notification-stream.js";
import { notificationReadsOnModel, openNotificationBody, openNotificationList } from "./notification-sources.js";
import { notificationListProjection, notificationProjection, type ServedNotificationRecord } from "../../../runs/projections/notification-list.js";
import { notificationSourceEventOf, notificationWireOf, NotificationWireSchema, type NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import { NotificationCollectionOperationSchema, NotificationCollectionTargetSchema, notificationCollectionTarget, type NotificationCollectionOperation } from "../../../../models/notifications/notifications.js";
import { NotificationTriggerEventSchema, notificationStandingSources } from "../../../../rules/notifications/notification-triggers.js";
import { createNotificationDisplayContext, notificationDisplayRunId } from "../../../runs/queries/notification-display.js";
import { createNotificationTargetQuery } from "../../../runs/queries/notifications.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { ocrHostRun } from "../../../runs/queries/ocr-record-members.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import type { createDashboardApp } from "../../../transports/http/routes/api.js";
import type { DashboardRuntimeResources } from "./runtime-resources.js";
import type { composeShell } from "./shell.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";

type NotificationWiringInput = Pick<DashboardRuntimeResources, "database" | "clock" | "lifecycle"> & { descriptors: typeof notificationDescriptors };
const RUN_EVIDENCE = ["runs", "deleted_runs", "run_checkpoints", "run_receipts", "gate_results", "run_state_facts"] as const;
const SHARED_ROW_EVIDENCE = ["notification_states", "commands", "command_audits"] as const;
const LIST_SOURCES = ["notifications", ...SHARED_ROW_EVIDENCE, ...RUN_EVIDENCE] as const;

export function composeNotificationReads(database: NotificationWiringInput["database"], history: NotificationWiringInput["database"] = database) {
  const native = database.authority.notifications;
  const list = (actor: string): readonly ServedNotificationRecord[] => {
    if (history === database) return native.listByActor(actor);
    return history.withAuthorityReadSnapshot(() => database.withAuthorityReadSnapshot(() => {
      if (history.getMeta().authorityGeneration !== database.getMeta().authorityGeneration) throw new AuthoritySnapshotChangedError();
      const nativeIds = new Set(native.listByActor(actor).map(record => record.notificationId));
      return history.authority.notifications.listByActor(actor)
        .map<ServedNotificationRecord>(record => nativeIds.has(record.notificationId) ? record : { ...record, readOnlyHistory: true });
    }));
  };
  return { list, collection: (actor: string, operation: NotificationCollectionOperation) =>
    database.withAuthorityReadSnapshot(() => native.collection(actor, operation)) };
}

export function createHistoryNotificationTarget(history: AuthorityDatabase, reader: Pick<RunRecordService, "read">, descriptors: { resolve(workflowId: string): unknown }) {
  return createNotificationTargetQuery({ get: history.authority.notifications.get, read: id => reader.read(id), failure: history.authority.failures.get, descriptors,
    host: run => history.withAuthorityReadSnapshot(() => ocrHostRun(history.authority, run)),
    command: commandId => history.authority.commands.readForNotice(commandId),
    workerWorkflow: workerId => history.authority.workerSlots.get(workerId)?.workflow,
    bulk: bulkCommandId => { const acceptance = history.authority.commands.getBulk(bulkCommandId); return acceptance === undefined ? undefined : { acceptance, children: history.authority.commands.listBulkChildren(bulkCommandId) }; } });
}

type NotificationProjectionInput = Pick<NotificationWiringInput, "database" | "descriptors"> & {
  lifecycle: Pick<RunRecordService, "read">;
};

function createProjectionDependencies({ database, lifecycle, descriptors }: NotificationProjectionInput) {
  const runEvidence = database.changes.trackAuthorityRuns(RUN_EVIDENCE);
  const commandById = (id: string) => database.authority.commands.get(id);
  const display = createNotificationDisplayContext({
      presentation: {
        listCheckpoints: (workflowId, itemId, runId) => database.authority.runCheckpoints.listByItem(workflowId, itemId, runId),
        listGateResults: runId => database.authority.gateResults.listByRun(runId),
      },
      runStateFacts: database.authority.runStateFacts,
      read: id => lifecycle.read(id),
      descriptor: id => descriptors.resolve(id),
      receipt: id => database.authority.evidenceReceipts.findByRun(id),
      command: commandById,
      checkpoints: { listByAttempt: (workflowId, itemId, nodeId, attempt) => database.authority.runCheckpoints.listByAttempt(workflowId, itemId, nodeId, attempt) },
  });
  return () => {
    const sources = new Map<string, ReturnType<typeof database.authority.notificationPublications.latest>>();
    const runs = new Map<string, ReturnType<typeof lifecycle.read>>();
    const commands = new Map<string, ReturnType<typeof commandById>>();
    const source = (id: string) => {
      if (!sources.has(id)) sources.set(id, database.authority.notificationPublications.latest(id));
      return sources.get(id);
    };
    const read = (id: string) => {
      const held = runs.get(id);
      if (held !== undefined) return held;
      const current = lifecycle.read(id);
      runs.set(id, current);
      return current;
    };
    const command = (id: string) => {
      if (!commands.has(id)) commands.set(id, commandById(id));
      return commands.get(id);
    };
    const revision = runEvidence() ?? (() => undefined);
    return { display: (record: ServedNotificationRecord) => display(record, revision, read, command), source, descriptors,
      linkedRunId: (record: ServedNotificationRecord) => notificationDisplayRunId(record, command), revision, standing: notificationStandingSources({
      runs: { get: id => database.authority.runs.get(id) },
      notificationPublications: { latest: source },
      notificationHealth: { get: concern => database.authority.notificationHealth.get(concern) },
      commands: { readForNotice: id => database.authority.commands.readForNotice(id) },
    }) };
  };
}

type Publications = NonNullable<Parameters<typeof composeShell>[0]["notificationPublications"]>;
const PublicationViewSchema = z.strictObject({ listed: NotificationWireSchema, target: NotificationTargetSchema, standing: z.literal(true).optional() });

export function composeModelPublications(input: Pick<DashboardRuntimeResources, "notificationInbox" | "clock"> & {
  readLanes: Pick<DashboardReadLanes, "model">;
}): Extract<Publications, { resolve: unknown }> {
  const model = input.readLanes.model;
  if (model === undefined) throw new Error("notification-model-missing");
  return { subscribe: input.notificationInbox.onPublication, resolve: async (arrival, signal) => {
    const { notification: record, event, durable, sourceId } = arrival;
    const { actorId, notificationId } = record;
    const body = await openNotificationBody(model, `notification-publication:${notificationId}`, signal);
    const result: unknown = JSON.parse(body);
    if (result === null) throw new Error(`NOTIFICATION_PUBLICATION_NOT_LISTED: ${notificationId}`);
    const { listed, target, standing } = PublicationViewSchema.parse(result);
    const context = listed.kind === "backfill-gap" ? { state: "not-applicable" } as const : listed.context;
    const workflowId = "workflowId" in event ? event.workflowId : undefined;
    const summary = readStoredNotificationSummary(record.summary, notificationDescriptors.resolve, workflowId, context);
    const source = notificationSourceEventOf(record, { actorId, notificationId, adopted: false, event });
    const notification = notificationWireOf({ ...record, summary }, input.clock.nowMs(), context, source, undefined, standing);
    return { publication: { sourceId: FingerprintSchema.parse(sourceId), actorId, durable, notification }, listed, target };
  } };
}

export function composeNotificationPublications(input: NotificationWiringInput & Pick<DashboardRuntimeResources, "notificationInbox">
  & { target: ReturnType<typeof composeNotificationRoutes>["target"] }): Extract<Publications, { project: unknown }> {
  const { database, clock, notificationInbox, target } = input;
  const projectionDependencies = createProjectionDependencies(input);
  return { subscribe: notificationInbox.onPublication,
    target: publication => target(publication.notification.notificationId, publication.notification.actorId),
    project: publication => database.withAuthorityReadSnapshot(() => {
      const { actorId, notificationId } = publication.notification;
      const now = clock.nowMs();
      const current = database.authority.notifications.get(notificationId);
      if (current === undefined || current.actorId !== actorId || current.clearedAt !== undefined) throw new Error(`NOTIFICATION_PUBLICATION_NOT_LISTED: ${notificationId}`);
      const deps = projectionDependencies();
      const notification = notificationProjection(publication.notification, now, { ...deps,
        source: () => ({ actorId, notificationId, adopted: false, event: publication.event }),
      });
      const event = publication.event;
      const listed = event.kind !== "storage-degraded" ? notification
        : notificationListProjection(database.authority.notifications.listByActor(actorId).filter(record => {
          if (record.trigger !== "storage" || record.clearedAt !== undefined) return false;
          const source = deps.source(record.notificationId)?.event;
          if (source === undefined) return false;
          const parsed = NotificationTriggerEventSchema.parse(source);
          return parsed.kind === "storage-degraded" && parsed.concern === event.concern;
        }), now, deps).find(row => row.notificationId === notificationId
          || (row.kind === "notification" && row.group?.members.some(member => member.notificationId === notificationId) === true));
      if (listed === undefined) throw new Error(`NOTIFICATION_PUBLICATION_NOT_LISTED: ${notificationId}`);
      return { publication: { sourceId: FingerprintSchema.parse(publication.sourceId), actorId, durable: publication.durable, notification }, listed };
    }) };
}

function createNotificationListProjector(input: NotificationProjectionInput, list: ReturnType<typeof composeNotificationReads>["list"]) {
  const { database } = input;
  const projectionDependencies = createProjectionDependencies(input);
  const position = database.changes.trackAuthorityTables(LIST_SOURCES, "poll-hint");
  const evidencePosition = database.changes.trackAuthorityTables(SHARED_ROW_EVIDENCE);
  type List = ReturnType<typeof notificationListProjection>;
  type Member = Readonly<{ version: number; readOnlyHistory: boolean; until: number; row: NotificationWire; runId: string | undefined; runRevision: number | undefined }>;
  const retained = new Map<string, { position: number; evidence: number | undefined; from: number; until: number; rows: List; members: Map<string, Member> }>();
  const within = (entry: { from: number; until: number }, now: number) => now >= entry.from && now < entry.until;
  const project = (actor: string, now: number): List => {
    const current = position();
    const prior = retained.get(actor);
    if (prior !== undefined && prior.position === current && within(prior, now)) return prior.rows;
    const records = list(actor);
    const evidence = evidencePosition();
    const previous = evidence !== undefined && prior?.evidence === evidence && prior.from <= now ? prior.members : undefined;
    const members = new Map<string, Member>();
    const deps = projectionDependencies();
    let until = Infinity;
    const projected = notificationListProjection(records, now, deps, (record, nowMs) => {
      const readOnlyHistory = record.readOnlyHistory === true;
      const saved = previous?.get(record.notificationId);
      if (saved?.version === record.version && saved.readOnlyHistory === readOnlyHistory && nowMs < saved.until
        && (saved.runId === undefined || saved.runRevision === deps.revision(saved.runId))) {
        members.set(record.notificationId, saved);
        until = Math.min(until, saved.until);
        return saved.row;
      }
      const expiry = !readOnlyHistory && record.snooze.state === "snoozed" ? Date.parse(record.snooze.until) : Infinity;
      const validUntil = expiry > nowMs ? expiry : Infinity;
      const row = notificationProjection(record, nowMs, deps);
      const runId = deps.linkedRunId(record);
      members.set(record.notificationId, { version: record.version, readOnlyHistory, until: validUntil, row,
        runId, runRevision: runId === undefined ? undefined : deps.revision(runId) });
      until = Math.min(until, validUntil);
      return row;
    });
    const rows = prior !== undefined && isDeepStrictEqual(projected, prior.rows) ? prior.rows : projected;
    if (current === undefined) retained.delete(actor);
    else retained.set(actor, { position: current, evidence, from: now, until, rows, members });
    return rows;
  };
  return { project, position, retained, within };
}

export const notificationDescriptors = { resolve: (workflowId: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor };
function renderNotifications(native: AuthorityDatabase, history: AuthorityDatabase, notices: readonly ServedNotificationRecord[], now: number) {
  const reader = createRunReadLaneReader(history), actor = LOCAL_OPERATOR_ACTOR_ID;
  const records = native === history ? notices : composeNotificationReads(native, history).list(actor);
  const target = createHistoryNotificationTarget(history, reader, notificationDescriptors);
  const deps = createProjectionDependencies({ database: history, lifecycle: reader, descriptors: notificationDescriptors });
  const targets = new Map<string, ReturnType<typeof target>>(records.map(({ notificationId }) => [notificationId, NotificationTargetSchema.parse(target(notificationId, actor))]));
  const collections = new Map(NotificationCollectionOperationSchema.options.map(op => [op, NotificationCollectionTargetSchema.parse(notificationCollectionTarget(notices, actor, op))]));
  let until = Infinity;
  for (const record of notices) {
    if (record.snooze.state !== "snoozed") continue;
    const expiry = Date.parse(record.snooze.until);
    if (expiry > now) until = Math.min(until, expiry);
  }
  const standing = new Set<string>();
  const list = notificationListProjection(records, now, deps(), (record, at, dependencies) => {
    const row = notificationProjection(record, at, dependencies);
    if (row.kind !== "backfill-gap" && row.standing) standing.add(row.notificationId);
    return row;
  });
  const listed = new Map<string, NotificationWire>();
  for (const row of list) {
    listed.set(row.notificationId, row);
    if (row.kind !== "notification" || row.group === undefined) continue;
    for (const member of row.group.members) listed.set(member.notificationId, row);
  }
  return { from: now, until, view: { list, listed, standing, targets, collections } };
}

const modelLists = new WeakMap<object, ReturnType<typeof renderNotifications>>();
export function notificationInboxView(entities: ModelEntities, native: AuthorityDatabase, history: AuthorityDatabase) {
  const now = systemClock.nowMs(), prior = modelLists.get(entities);
  const current = prior && prior.from <= now && now < prior.until ? prior : renderNotifications(native, history, entities.globals.notices, now);
  modelLists.set(entities, current);
  return current.view;
}

export const notificationView = {
  update(entities, changes) {
    const dirty = updateNotificationIndex(entities, changes);
    if (dirty) modelLists.delete(entities);
    return dirty;
  },
  render(entities, native, history, key) {
    if (key === "notifications") return notificationCandidates(entities, native);
    const view = notificationInboxView(entities, native, history);
    if (key === "notification-list") return view.list;
    if (key.startsWith("notification-publication:")) {
      const id = key.slice("notification-publication:".length);
      const listed = view.listed.get(id);
      if (listed === undefined) return null;
      return { listed, target: view.targets.get(id), standing: view.standing.has(id) || undefined };
    }
    if (key.startsWith("notification-target:")) return view.targets.get(key.slice("notification-target:".length))
      ?? NotificationTargetSchema.parse({ kind: "refused", reason: "notification-unavailable" });
    const operation = NotificationCollectionOperationSchema.parse(key.slice("notification-collection:".length));
    const collection = view.collections.get(operation);
    if (collection === undefined) throw new Error("notification-model-collection-missing");
    return collection;
  },
} satisfies NotificationView;

type NotificationRoutes = NonNullable<Parameters<typeof createDashboardApp>[0]["notifications"]>;
type NotificationListSource = NonNullable<Parameters<typeof composeShell>[0]["notificationList"]>;

export function composeNotificationRoutes(input: NotificationWiringInput & Pick<DashboardRuntimeResources, "assertCurrent" | "notificationObserver"> & {
  notificationTarget: ReturnType<typeof createNotificationTargetQuery>;
  notificationReads?: ReturnType<typeof composeNotificationReads>;
  readLanes?: Pick<DashboardReadLanes, "model">;
  reportListReadFailure?: () => void;
}): NotificationRoutes & { streamList: NotificationListSource; pollList: () => Promise<void> | void } {
  const { database, clock, assertCurrent, notificationObserver, notificationTarget, readLanes } = input;
  const { list, collection } = input.notificationReads ?? composeNotificationReads(database);
  const { project, position, retained, within } = createNotificationListProjector(input, list);
  const snapshot = (actor: string) => database.withAuthorityReadSnapshot(() => project(actor, clock.nowMs()));
  const model = readLanes?.model;
  if (readLanes !== undefined && model === undefined) throw new Error("notification-model-missing");
  return {
    withSnapshot: (actor, respond) => database.withAuthorityReadSnapshot(() => {
      const rows = project(actor, clock.nowMs());
      return respond(retained.has(actor) ? rows : undefined, () => rows);
    }),
    collection: (actor, operation) => {
      assertCurrent();
      const value = collection(actor, operation);
      assertCurrent();
      return value;
    },
    snapshot,
    target: (id, actor) => database.withAuthorityReadSnapshot(() => notificationTarget(id, actor)),
    status: notificationObserver.status,
    ...(model === undefined ? {} : { lane: notificationReadsOnModel(model, assertCurrent) }),
    ...notificationStream({
      snapshot, reportListReadFailure: input.reportListReadFailure,
      readLaneList: model === undefined ? undefined : () => openNotificationList(model),
      current: rows => {
        const prior = retained.get(LOCAL_OPERATOR_ACTOR_ID);
        return prior?.rows === rows && prior.position === position() && within(prior, clock.nowMs());
      },
    }),
  };
}
