import { NotificationFoldRequestSchema, NotificationRecordOutcomeSchema, NotificationRecordSchema, NotificationStateRequestSchema, notificationCollectionTarget, requireMutableNotification, type NotificationCollectionOperation, type NotificationRecord, type NotificationRecordOutcome } from "../../../../models/notifications/notifications.js";
import { initialNotificationColumns } from "../native-record-row.js";
import { ActorIdSchema, FingerprintSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type NotificationConnection = Pick<
  AuthorityConnection,
  "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord" | "repositories"
>;

export function createNotificationRepository(connection: NotificationConnection): AuthorityRepositories["notifications"] {
  const write = (record: NotificationRecord, mode: "insert" | "update"): void => {
    const result = mode === "insert"
      ? connection.prepare(`
            INSERT INTO notifications
              (id, actor_id, dedupe_fingerprint, status, seen_count, version, run_id, payload_json, publications_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(...Object.values(initialNotificationColumns(record)))
      : connection.prepare(`
            UPDATE notifications
            SET status = ?, seen_count = ?, version = ?, payload_json = ?, updated_at = ?
            WHERE id = ? AND version = ?
          `).run(
          record.status, record.count, record.version, canonicalJsonStringify(record), record.updatedAt,
          record.notificationId, record.version - 1,
        );
    const changes = sqliteChanges(result.changes);
    if (changes !== 1) throw new Error(`notification ${record.notificationId} ${mode} affected ${String(changes)} rows`);
  };
  const findByDedupe = (actorId: string, dedupeFingerprint: string): NotificationRecord | undefined => {
    const row = connection.prepare(`
        SELECT * FROM notifications WHERE actor_id = ? AND dedupe_fingerprint = ?
      `).get(ActorIdSchema.parse(actorId), FingerprintSchema.parse(dedupeFingerprint));
    if (row === undefined) return undefined;
    return connection.parseNativeRow("notifications",row,NotificationRecordSchema);
  };
  return Object.freeze({
    create: (input: unknown) => {
      const record = NotificationRecordSchema.parse(input);
      const json = canonicalJsonStringify(record);
      return connection.authorityWrite("notifications", () => {
        const existing = connection.readRecord("notifications", record.notificationId, NotificationRecordSchema);
        if (existing !== undefined) {
          if (canonicalJsonStringify(existing) !== json) {
            throw new Error(`notification ${record.notificationId} already exists with different content`);
          }
          return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
        }
        write(record, "insert");
        return { result: Object.freeze({ state: "inserted" as const, record }), changes: 1 };
      });
    },
    fold: (input: unknown): NotificationRecordOutcome => {
      const request = NotificationFoldRequestSchema.parse(input);
      return connection.authorityWrite("notifications", () => {
        const existing = findByDedupe(request.actorId, request.dedupeFingerprint);
        if (existing === undefined) {
          throw new Error(`notification fold found no row for ${request.actorId} fingerprint ${request.dedupeFingerprint}`);
        }
        requireMutableNotification(existing);
        if (Date.parse(request.seenAt) < Date.parse(existing.lastSeenAt)) {
          throw new Error(`notification ${existing.notificationId} cannot fold an observation older than its last seen instant`);
        }
        const { clearedAt: _cleared, ...uncleared } = existing;
        const folded = NotificationRecordSchema.parse({
          ...uncleared,
          title: request.title,
          summary: request.summary,
          // A repeat is news again: the operator has not seen this occurrence, even one they cleared.
          status: "unread",
          snooze: existing.snooze,
          count: existing.count + 1,
          lastSeenAt: request.seenAt,
          version: existing.version + 1,
          updatedAt: request.seenAt,
        });
        write(folded, "update");
        return {
          result: NotificationRecordOutcomeSchema.parse({ state: "folded", notification: folded }),
          changes: 1,
        };
      });
    },
    updateState: (input: unknown) => {
      const request = NotificationStateRequestSchema.parse(input);
      return connection.authorityWrite("notifications", () => {
        const existing = connection.readRecord("notifications", request.notificationId, NotificationRecordSchema);
        if (existing === undefined) throw new Error(`notification ${request.notificationId} does not exist`);
        requireMutableNotification(existing);
        if (existing.version !== request.expectedVersion) {
          throw new Error(`notification ${request.notificationId} is at version ${String(existing.version)}, not ${String(request.expectedVersion)}`);
        }
        const updated = NotificationRecordSchema.parse({
          ...existing,
          status: request.status,
          snooze: request.snooze,
          ...(request.clearedAt === undefined ? {} : { clearedAt: request.clearedAt }),
          version: existing.version + 1,
          updatedAt: request.updatedAt,
        });
        write(updated, "update");
        return { result: updated, changes: 1 };
      });
    },
    collection: (actorId: string, operation: NotificationCollectionOperation) => notificationCollectionTarget(connection.repositories().notifications.listByActor(actorId), actorId, operation),
    get: (notificationId: string) => connection.readRecord("notifications", notificationId, NotificationRecordSchema),
    findByDedupe,
    listByActor: (actorId: string, status?: unknown) => {
      const rows = status === undefined
        ? connection.prepare(`
              SELECT * FROM notifications WHERE actor_id = ? ORDER BY created_at, id
            `).all(ActorIdSchema.parse(actorId))
        : connection.prepare(`
              SELECT * FROM notifications WHERE actor_id = ? AND status = ? ORDER BY created_at, id
            `).all(ActorIdSchema.parse(actorId), NotificationRecordSchema.shape.status.parse(status));
      return Object.freeze(rows.map((row) => connection.parseNativeRow("notifications",row,NotificationRecordSchema)));
    },
  });
}
