import { laneTrace } from "../../../storage/sqlite/lane-close-trace.js";
import type { ModelEntities } from "../../../storage/sqlite/read-model/model-entities.js";
import type { NotificationView } from "../../../storage/sqlite/read-model/model-replica.js";
import { notificationCandidates, updateNotificationIndex } from "../../../runs/projections/read-model/notification-view.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { NotificationTargetSchema } from "../../../../models/notifications/notification-target.js";
import { NotificationCollectionOperationSchema, notificationCollectionTarget } from "../../../../models/notifications/notifications.js";
import type { NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { notificationListProjection, notificationProjection, type ServedNotificationRecord } from "../../../runs/projections/notification-list.js";
import { composeNotificationReads, createHistoryNotificationTarget, createProjectionDependencies, notificationDescriptors } from "./notification-wiring.js";

type RenderRead = Pick<Parameters<NotificationView["render"]>[3], "phase" | "checkClosing">;

function nextSnoozeExpiry(notices: readonly ServedNotificationRecord[], now: number) {
  let until = Infinity;
  for (const record of notices) {
    if (record.snooze.state !== "snoozed") continue;
    const expiry = Date.parse(record.snooze.until);
    if (expiry > now) until = Math.min(until, expiry);
  }
  return until;
}

function renderNotifications(native: AuthorityDatabase, history: AuthorityDatabase, notices: readonly ServedNotificationRecord[],
  { now, read }: { now: number; read: RenderRead | undefined }) {
  const reader = createRunReadLaneReader(history), actor = LOCAL_OPERATOR_ACTOR_ID;
  const records = native === history ? notices : composeNotificationReads(native, history).list(actor);
  const target = createHistoryNotificationTarget(history, reader, notificationDescriptors);
  const deps = createProjectionDependencies({ database: history, lifecycle: reader, descriptors: notificationDescriptors });
  const targets = new Map<string, ReturnType<typeof target>>(records.map(({ notificationId }) => {
    read?.phase("targets");
    read?.checkClosing();
    return [notificationId, NotificationTargetSchema.parse(target(notificationId, actor))] as const;
  }));
  const collections = new Map(NotificationCollectionOperationSchema.options.map(op => {
    read?.phase(`collections ${op}`);
    read?.checkClosing();
    return [op, notificationCollectionTarget(notices, actor, op)] as const;
  }));
  read?.phase("snooze expiry");
  read?.checkClosing();
  const until = nextSnoozeExpiry(notices, now);
  read?.phase("row preparation");
  read?.checkClosing();
  const standing = new Set<string>();
  laneTrace("deps start");
  const held = deps();
  laneTrace("deps end");
  const list = notificationListProjection(records, now, held, (record, at, dependencies) => {
    read?.phase("rows");
    read?.checkClosing();
    const row = notificationProjection(record, at, dependencies);
    if (row.kind !== "backfill-gap" && row.standing) standing.add(row.notificationId);
    return row;
  });
  laneTrace("rows end");
  const listed = new Map<string, NotificationWire>();
  for (const row of list) {
    read?.phase("assembly");
    read?.checkClosing();
    listed.set(row.notificationId, row);
    if (row.kind !== "notification" || row.group === undefined) continue;
    for (const member of row.group.members) {
      read?.checkClosing();
      listed.set(member.notificationId, row);
    }
  }
  return { from: now, until, view: { list, listed, standing, targets, collections } };
}

const modelLists = new WeakMap<object, ReturnType<typeof renderNotifications>>();
export function notificationInboxView(entities: ModelEntities, native: AuthorityDatabase, history: AuthorityDatabase, read?: RenderRead) {
  const now = systemClock.nowMs(), prior = modelLists.get(entities);
  const current = prior && prior.from <= now && now < prior.until ? prior : renderNotifications(native, history, entities.globals.notices, { now, read });
  read?.checkClosing();
  modelLists.set(entities, current);
  return current.view;
}

export const notificationView = {
  update(entities, changes) {
    const dirty = updateNotificationIndex(entities, changes);
    if (dirty) modelLists.delete(entities);
    return dirty;
  },
  render(entities, native, history, read) {
    const { key } = read;
    if (key === "notifications") return notificationCandidates(entities, native);
    const view = notificationInboxView(entities, native, history, read);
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
