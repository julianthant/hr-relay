import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { RunExistence } from "../../../models/config/authority.js";
import { z } from "zod";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { ActorIdSchema, FingerprintSchema, IsoInstantSchema, NotificationIdSchema } from "../../../rules/identity/ids.js";
import { NotificationDeliverabilitySchema, NotificationTriggerEventSchema, notificationDeliverability, projectNotificationTrigger } from "../../../rules/notifications/notification-triggers.js";
import { NotificationRecordSchema, type NotificationRecord } from "../../../models/notifications/notifications.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { NotificationPublicationDispositionSchema } from "../../../models/notifications/notification-vocabulary.js";

const NotificationDeliveryOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("suppressed-snoozed"), until: IsoInstantSchema }),
  z.strictObject({ state: z.literal("no-channel") }),
  z.strictObject({ state: z.literal("not-requested-existing") }),
]);

const NotificationPublishReportSchema = z.strictObject({
  notification: NotificationRecordSchema,
  durable: NotificationPublicationDispositionSchema,
  delivery: NotificationDeliveryOutcomeSchema,
});
export type NotificationPublishReport = z.infer<typeof NotificationPublishReportSchema>;

export interface NotificationPublication {
  readonly sourceId: string;
  readonly notification: NotificationRecord;
  readonly event: z.infer<typeof NotificationTriggerEventSchema>;
  readonly durable: "created" | "folded";
}

export interface NotificationInbox {
  onPublication(this: void, listener: (publication: NotificationPublication) => void): () => void;
  publish(event: unknown, source?: Readonly<{ identity: string; occurredAt: string }>): Promise<NotificationPublishReport>;
  record(event: unknown): NotificationPublishReport;
  list(actorId: string, status?: "unread" | "read"): readonly NotificationRecord[];
  get(notificationId: string): NotificationRecord | undefined;
  markRead(notificationId: string, expectedVersion: number): NotificationRecord;
  markUnread(notificationId: string, expectedVersion: number): NotificationRecord;
  snooze(notificationId: string, expectedVersion: number, until: string): NotificationRecord;
  clearSnooze(notificationId: string, expectedVersion: number): NotificationRecord;
}


interface NotificationAuthority {
  readonly authority: Pick<AuthorityRepositories, "notifications" | "notificationPublications">;
  afterAuthorityCommit(publish: () => void): void;
  withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result;
}

export interface NotificationInboxDependencies {
  readonly runReader?: { read(runId: string): RunExistence };
  readonly authority: NotificationAuthority;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly actorId: string;
}

export function notificationSourceId(actorId: string, occurrence: string) {
  return FingerprintSchema.parse(sha256Hex(`hrauto:notification-source:v1\0${actorId}\0${occurrence}`));
}

type InboxContext = ReturnType<typeof inboxContext>;

function inboxContext(dependencies: NotificationInboxDependencies) {
  const listeners = new Set<(publication: NotificationPublication) => void>();
  const repository = dependencies.authority.authority.notifications;
  const actorId = ActorIdSchema.parse(dependencies.actorId);
  const now = (): string => IsoInstantSchema.parse(dependencies.clock.now().toISOString());

  const restate = (
    notificationId: string,
    expectedVersion: number,
    status: "unread" | "read",
    snooze: NotificationRecord["snooze"],
  ): NotificationRecord => repository.updateState({
    notificationId: NotificationIdSchema.parse(notificationId),
    expectedVersion,
    status,
    snooze,
    updatedAt: now(),
  });

  const current = (notificationId: string): NotificationRecord => {
    const record = repository.get(NotificationIdSchema.parse(notificationId));
    if (record === undefined) throw new Error(`notification ${notificationId} does not exist`);
    if (record.actorId !== actorId) throw new Error("NOTIFICATION_ACTOR_MISMATCH");
    return record;
  };
  return { dependencies, listeners, repository, actorId, now, restate, current };
}

function preparePublication({ actorId, now }: InboxContext, event: unknown, source?: Parameters<NotificationInbox["publish"]>[1]) {
  const trigger = NotificationTriggerEventSchema.parse(event);
  const projection = projectNotificationTrigger(trigger);
  const seenAt = now();
  const occurredAt = source === undefined ? seenAt : IsoInstantSchema.parse(source.occurredAt);
  const occurrence = source === undefined ? canonicalJsonStringify(trigger) : FingerprintSchema.parse(source.identity);
  const sourceId = notificationSourceId(actorId, occurrence);
  return { trigger, projection, seenAt, occurredAt, sourceId, source, actorId };
}

type Publication = ReturnType<typeof preparePublication>;

function requireRun(dependencies: NotificationInboxDependencies, trigger: Publication["trigger"]) {
  if ("runId" in trigger) {
    if (dependencies.runReader === undefined) throw new Error("NOTIFICATION_RUN_READER_NOT_CONFIGURED");
    const existence = dependencies.runReader.read(trigger.runId);
    if (existence.state !== "present") {
      throw new Error(`NOTIFICATION_RUN_UNAVAILABLE: ${trigger.runId} is ${existence.state}`);
    }
    if (existence.run.envelope.runId !== trigger.runId || existence.run.envelope.workflow !== trigger.workflowId) {
      throw new Error(`NOTIFICATION_RUN_IDENTITY_MISMATCH: ${trigger.runId}`);
    }
  }
}

function createRecord(dependencies: NotificationInboxDependencies, { actorId, projection, seenAt }: Publication) {
  return NotificationRecordSchema.parse({
    notificationId: NotificationIdSchema.parse(dependencies.ids.uuid()),
    actorId,
    dedupeFingerprint: projection.dedupeFingerprint,
    trigger: projection.trigger,
    channel: projection.channel,
    status: "unread",
    snooze: { state: "not-snoozed" },
    title: projection.title,
    summary: projection.summary,
    links: projection.links,
    count: 1,
    lastSeenAt: seenAt,
    version: 1,
    createdAt: seenAt,
    updatedAt: seenAt,
  });
}

function settle(dependencies: NotificationInboxDependencies, publication: Publication) {
  const { trigger, projection, seenAt, occurredAt, sourceId, source, actorId } = publication;
  return dependencies.authority.withAuthorityTransaction((repositories) => {
    const publications = repositories.notificationPublications;
    const replay = publications.get(sourceId);
    if (replay !== undefined) {
      if (canonicalJsonStringify(replay.event) !== canonicalJsonStringify(trigger)) throw new Error("NOTIFICATION_SOURCE_CONFLICT");
      const record = repositories.notifications.get(replay.notificationId);
      if (record === undefined) throw new Error("NOTIFICATION_SOURCE_OWNER_MISSING");
      return { durable: "existing" as const, notification: record };
    }
    requireRun(dependencies, trigger);
    const notifications = repositories.notifications;
    const existing = notifications.findByDedupe(actorId, projection.dedupeFingerprint);
    const remember = (record: NotificationRecord, adopted: boolean) => publications.create({
      sourceId, actorId, notificationId: record.notificationId, event: trigger, occurredAt, createdAt: seenAt, adopted,
    });

    if (existing !== undefined && (projection.trigger === "backfill-gap" ||
      (source !== undefined && occurredAt <= existing.lastSeenAt && publications.latest(existing.notificationId) === undefined))) {
      remember(existing, true);
      return { durable: "existing" as const, notification: existing };
    }
    if (existing === undefined) {
      const created = notifications.create(createRecord(dependencies, publication));
      remember(created.record, false);
      return { durable: "created" as const, notification: created.record };
    }
    const folded = notifications.fold({
      actorId,
      dedupeFingerprint: projection.dedupeFingerprint,
      seenAt,
      title: projection.title,
      summary: projection.summary,
    });
    remember(folded.notification, false);
    return { durable: "folded" as const, notification: folded.notification };
  });
}

function publish(context: InboxContext, event: unknown, source?: Parameters<NotificationInbox["publish"]>[1]): NotificationPublishReport {
  const { dependencies, current, listeners } = context;
  const prepared = preparePublication(context, event, source);
  const { trigger, seenAt, sourceId } = prepared;
  const settled = settle(dependencies, prepared);
  const notification = settled.notification;
  const durable = settled.durable;

  if (durable === "existing") {
    return NotificationPublishReportSchema.parse({
      notification,
      durable,
      delivery: { state: "not-requested-existing" },
    });
  }

  const deliverability = NotificationDeliverabilitySchema.parse(
    notificationDeliverability(notification, seenAt),
  );
  let delivery: z.infer<typeof NotificationDeliveryOutcomeSchema>;
  if (deliverability.state === "suppressed-snoozed") {
    delivery = { state: "suppressed-snoozed", until: deliverability.until };
  } else {
    delivery = { state: "no-channel" };
  }

  dependencies.authority.afterAuthorityCommit(() => {
    const publication = { sourceId, notification: current(notification.notificationId), event: trigger, durable };
    for (const listener of listeners) listener(publication);
  });
  return NotificationPublishReportSchema.parse({ notification, durable, delivery });
}

export function createNotificationInbox(
  dependencies: NotificationInboxDependencies,
): NotificationInbox {
  const context = inboxContext(dependencies);
  const { listeners, repository, restate, current } = context;
  return Object.freeze({
    onPublication(listener: (publication: NotificationPublication) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish: async (event: unknown, source?: Readonly<{ identity: string; occurredAt: string }>) => publish(context, event, source),
    record: (event: unknown) => publish(context, event),
    list: (listActorId: string, status?: "unread" | "read") => (status === undefined
      ? repository.listByActor(ActorIdSchema.parse(listActorId))
      : repository.listByActor(ActorIdSchema.parse(listActorId), status)),
    get: (notificationId: string) => repository.get(NotificationIdSchema.parse(notificationId)),
    markRead: (notificationId: string, expectedVersion: number) =>
      restate(notificationId, expectedVersion, "read", current(notificationId).snooze),
    markUnread: (notificationId: string, expectedVersion: number) =>
      restate(notificationId, expectedVersion, "unread", current(notificationId).snooze),
    snooze: (notificationId: string, expectedVersion: number, until: string) =>
      restate(notificationId, expectedVersion, current(notificationId).status, {
        state: "snoozed",
        until: IsoInstantSchema.parse(until),
      }),
    clearSnooze: (notificationId: string, expectedVersion: number) =>
      restate(notificationId, expectedVersion, current(notificationId).status, { state: "not-snoozed" }),
  });
}
