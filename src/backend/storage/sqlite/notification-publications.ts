import type { DatabaseSync } from "node:sqlite";
import type { TransactionState } from "./authority-database/transaction-scope.js";
import type { changeLogHighWater, readAuthorityChanges } from "./authority-change-admission.js";
import { readIntPragma } from "./authority-connection.js";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { ActorIdSchema, FingerprintSchema, IsoInstantSchema, NotificationIdSchema, NonNegativeIntSchema } from "../../../rules/identity/ids.js";
import { NotificationRecordSchema } from "../../../models/notifications/notifications.js";
import { projectNotificationTrigger, NotificationTriggerEventSchema, StorageHealthConcernSchema, StorageHealthStateSchema } from "../../../rules/notifications/notification-triggers.js";

export const NotificationPublicationSchema = z.strictObject({
  sourceId: FingerprintSchema,
  actorId: ActorIdSchema,
  notificationId: NotificationIdSchema,
  event: NotificationTriggerEventSchema,
  occurredAt: IsoInstantSchema,
  createdAt: IsoInstantSchema,
  adopted: z.boolean(),
});
export const NotificationHealthSchema = z.strictObject({
  concern: StorageHealthConcernSchema,
  active: z.boolean(),
  occurrence: NonNegativeIntSchema,
  observedAt: IsoInstantSchema,
  samples: z.array(z.strictObject({ at: IsoInstantSchema, bytes: NonNegativeIntSchema })).max(3),
  createdAt: IsoInstantSchema,
});
const HealthRowSchema = z.strictObject({ id: z.string(), payload_json: z.string(), updated_at: IsoInstantSchema });
const OwnerRowSchema = z.strictObject({ id: NotificationIdSchema, actor_id: ActorIdSchema, payload_json: z.string(), publications_json: z.string() });
const PublicationsSchema = z.array(NotificationPublicationSchema);
const RetiredIntegrityEventSchema = z.strictObject({
  kind: z.literal("storage-degraded"),
  concern: z.literal("integrity-check"),
  state: StorageHealthStateSchema,
  diagnosticFingerprint: FingerprintSchema,
});
const PredecessorPublicationsSchema = z.array(NotificationPublicationSchema.extend({
  event: NotificationTriggerEventSchema.or(RetiredIntegrityEventSchema),
}));
const PredecessorHealthSchema = NotificationHealthSchema.extend({ concern: StorageHealthConcernSchema.or(z.literal("integrity-check")) });

export function notificationHealthSchemaForVersion(schemaVersion: number) {
  return schemaVersion < INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION ? PredecessorHealthSchema : NotificationHealthSchema;
}

type Publication = z.infer<typeof PredecessorPublicationsSchema>[number];

function publicationsForVersion(schemaVersion: number): z.ZodType<Publication[]> {
  return schemaVersion < INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION ? PredecessorPublicationsSchema : PublicationsSchema;
}

function ownerPublications<Record extends Publication>(input: unknown, schema: z.ZodType<Record[]>) {
  const row = OwnerRowSchema.parse(input);
  const owner = NotificationRecordSchema.parse(JSON.parse(row.payload_json));
  if (owner.notificationId !== row.id || owner.actorId !== row.actor_id) throw new Error("notification-publication-owner-mismatch");
  const records = schema.parse(JSON.parse(row.publications_json));
  assertPublicationIdentities(owner, records);
  return { row, records };
}

export function validateNotificationPublicationArray(ownerInput: unknown, publicationsInput: unknown, schemaVersion: number = CURRENT_AUTHORITY_SCHEMA_VERSION): void {
  const owner = NotificationRecordSchema.parse(ownerInput);
  assertPublicationIdentities(owner, publicationsForVersion(schemaVersion).parse(publicationsInput));
}

function publicationIdentity(event: Publication["event"]) {
  if (event.kind === "storage-degraded" && event.concern === "integrity-check") {
    const { kind, concern, diagnosticFingerprint } = event;
    const identity = canonicalJsonStringify({ kind, concern, diagnosticFingerprint });
    return { trigger: "storage", channel: "ping", dedupeFingerprint: sha256Hex(`hrauto:notification-dedupe:v1\0${identity}`) };
  }
  return projectNotificationTrigger(event);
}

function assertPublicationIdentities(owner: z.infer<typeof NotificationRecordSchema>, records: readonly Publication[]): void {
  const seen = new Set<string>();
  for (const record of records) {
    const projection = publicationIdentity(record.event);
    if (seen.has(record.sourceId) || record.actorId !== owner.actorId || record.notificationId !== owner.notificationId
      || projection.dedupeFingerprint !== owner.dedupeFingerprint
      || projection.trigger !== owner.trigger || projection.channel !== owner.channel
      || Date.parse(record.createdAt) < Date.parse(owner.createdAt)
      || Date.parse(record.occurredAt) > Date.parse(record.createdAt)
      || record.adopted && (record.occurredAt > owner.lastSeenAt || record.createdAt < owner.createdAt)) {
      throw new Error("notification-publication-identity-mismatch");
    }
    seen.add(record.sourceId);
  }
}

function notificationOwners(database: DatabaseSync) {
  return database.prepare("SELECT id,actor_id,payload_json,publications_json FROM notifications ORDER BY created_at,id");
}

type MetadataDependencies = {
  database: DatabaseSync;
  state: Pick<TransactionState, "mode" | "commitCallbacks" | "savepointRollbacks">;
  changeLogHighWater: typeof changeLogHighWater;
  readAuthorityChanges: typeof readAuthorityChanges;
  mutate<T>(table: "notifications" | "notification_states", work: () => { result: T; changes: number }): T;
};

type CurrentPublication = z.infer<typeof NotificationPublicationSchema>;
type PublicationIndex = {
  sources: Map<string, CurrentPublication>;
  owners: Map<string, CurrentPublication[]>;
  cursor: number;
  version: number;
  rollbacks: number;
  pending?: () => void;
};

function readOwner(database: DatabaseSync, id: string) {
  const raw = database.prepare("SELECT id,actor_id,payload_json,publications_json FROM notifications WHERE id=?").get(id);
  return raw === undefined ? undefined : ownerPublications(raw, PublicationsSchema);
}

function addOwner(index: PublicationIndex, owner: ReturnType<typeof readOwner>) {
  if (owner === undefined) return;
  index.owners.set(owner.row.id, owner.records);
  for (const record of owner.records) {
    if (index.sources.has(record.sourceId)) throw new Error("notification-publication-source-conflict");
    index.sources.set(record.sourceId, record);
  }
}

function changedOwners(deps: MetadataDependencies, index: PublicationIndex, cursor: number) {
  const count = cursor - index.cursor;
  if (count < 0 || count > 256) return undefined;
  const changes = count === 0 ? [] : deps.readAuthorityChanges(deps.database, index.cursor, count);
  if (changes.length !== count || changes.some((entry, offset) => entry.seq !== index.cursor + offset + 1)) return undefined;
  const ids = new Set<string>();
  for (const entry of changes) {
    if (entry.table === "notifications") ids.add(NotificationIdSchema.parse(entry.rowKey[0]));
  }
  return ids;
}

function replaceOwners(database: DatabaseSync, index: PublicationIndex, ids: Set<string>) {
  for (const id of ids) {
    for (const record of index.owners.get(id) ?? []) index.sources.delete(record.sourceId);
    index.owners.delete(id);
  }
  for (const id of ids) addOwner(index, readOwner(database, id));
}

function refreshIndex(deps: MetadataDependencies, prior: PublicationIndex | undefined): PublicationIndex {
  const { database, state } = deps;
  const cursor = deps.changeLogHighWater(database);
  const version = readIntPragma(database, "data_version");
  const rollbacks = state.savepointRollbacks;
  if (prior !== undefined && prior.version === version && prior.rollbacks === rollbacks
    && (prior.pending === undefined || state.commitCallbacks.includes(prior.pending))) {
    const ids = changedOwners(deps, prior, cursor);
    if (ids !== undefined) {
      replaceOwners(database, prior, ids);
      prior.cursor = cursor;
      return prior;
    }
  }
  const index: PublicationIndex = { sources: new Map(), owners: new Map(), cursor, version, rollbacks };
  for (const row of notificationOwners(database).iterate()) addOwner(index, ownerPublications(row, PublicationsSchema));
  return index;
}

function publicationLookup(deps: MetadataDependencies) {
  let index: PublicationIndex | undefined;
  return (sourceId: string) => {
    const { state } = deps;
    if (state.mode !== "authority") return refreshIndex(deps, undefined).sources.get(sourceId);
    const prior = index;
    index = undefined;
    const current = refreshIndex(deps, prior);
    if (current.pending === undefined) {
      current.pending = () => { delete current.pending; };
      state.commitCallbacks.push(current.pending);
    }
    index = current;
    return structuredClone(current.sources.get(sourceId));
  };
}

export function createNotificationMetadataRepositories(deps: MetadataDependencies) {
  const lookup = publicationLookup(deps);
  const { database } = deps;
  const list = () => notificationOwners(database).all()
    .flatMap(raw => ownerPublications(raw, PublicationsSchema).records);
  return {
    notificationPublications: Object.freeze({
      get(id: string) { return lookup(FingerprintSchema.parse(id)); },
      list,
      latest(id: string) {
        const row = database.prepare("SELECT id,actor_id,payload_json,publications_json FROM notifications WHERE id=?").get(NotificationIdSchema.parse(id));
        return row === undefined ? undefined : ownerPublications(row, PublicationsSchema).records.filter(record => !record.adopted).at(-1);
      },
      create(input: unknown) { return deps.mutate("notifications", () => {
        const record = NotificationPublicationSchema.parse(input);
        const existing = lookup(record.sourceId);
        if (existing !== undefined) {
          if (canonicalJsonStringify(existing) !== canonicalJsonStringify(record)) throw new Error("notification-publication-source-conflict");
          return { result: existing, changes: 0 };
        }
        const raw = readOwner(database, record.notificationId);
        if (raw === undefined) throw new Error("notification-publication-owner-missing");
        const { row, records } = raw;
        const next = canonicalJsonStringify([...records, record]);
        ownerPublications({ ...row, publications_json: next }, PublicationsSchema);
        const changes = Number(database.prepare("UPDATE notifications SET publications_json=? WHERE id=? AND publications_json=?").run(next, row.id, row.publications_json).changes);
        if (changes !== 1) throw new Error("notification-publication-version-conflict");
        return { result: record, changes };
      }); },
    }),
    notificationHealth: Object.freeze({
      get(concern: string) { const row = database.prepare("SELECT * FROM notification_states WHERE id=?").get(StorageHealthConcernSchema.parse(concern)); return row === undefined ? undefined : healthFromRow(row, NotificationHealthSchema); },
      put(input: unknown) { return deps.mutate("notification_states", () => {
        const record = NotificationHealthSchema.parse(input);
        database.prepare("INSERT INTO notification_states(id,payload_json,updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at")
          .run(record.concern, canonicalJsonStringify(record), record.observedAt);
        return { result: record, changes: 1 };
      }); },
    }),
  };
}

function healthFromRow<Record extends { concern: string; observedAt: string }>(input: unknown, schema: z.ZodType<Record>): Record {
  const row = HealthRowSchema.parse(input);
  const record = schema.parse(JSON.parse(row.payload_json));
  if (record.concern !== row.id || record.observedAt !== row.updated_at) throw new Error("notification-health-identity-mismatch");
  return record;
}

export function validateNotificationMetadata(database: DatabaseSync, schemaVersion: number = CURRENT_AUTHORITY_SCHEMA_VERSION): void {
  const seen = new Set<string>();
  const publications = publicationsForVersion(schemaVersion);
  for (const raw of notificationOwners(database).iterate()) {
    for (const record of ownerPublications(raw, publications).records) {
      if (seen.has(record.sourceId)) throw new Error("notification-publication-source-conflict");
      seen.add(record.sourceId);
    }
  }
  for (const raw of database.prepare("SELECT * FROM notification_states").iterate()) {
    healthFromRow(raw, notificationHealthSchemaForVersion(schemaVersion));
  }
}
