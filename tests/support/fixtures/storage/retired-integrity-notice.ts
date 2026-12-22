import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const LEGACY_DIAGNOSTIC = "7f26b7efdd91a9ff2023f62e96cb0c6daf670be75226a7e57c59f4330423c925";
const LEGACY_DEDUPE = "6369f654a7317c411542a9b62392d0261f74431ec3b1ea4b5dbe2714fb1853de";
const LEGACY_SOURCE = "516f6c297210cc07383725939a4836257a4778e8b9bcc3ab677e8c068bc72094";
const StoredNotificationSchema = z.object({
  actor_id: z.string(), status: z.string(), seen_count: z.union([z.number(), z.bigint()]), version: z.union([z.number(), z.bigint()]),
  run_id: z.string().nullable(), payload_json: z.string(), publications_json: z.string(), created_at: z.string(), updated_at: z.string(),
});
const StoredPublicationsSchema = z.array(z.object({ event: z.object({ concern: z.string() }).loose() }).loose());

export function plantRetiredIntegrityNotice(database: DatabaseSync, keptId: string, title = "Storage failed — integrity-check"): string {
  const legacyId = randomUUID();
  const stored = StoredNotificationSchema.parse(database.prepare("SELECT * FROM notifications WHERE id=?").get(keptId));
  const publications = StoredPublicationsSchema.parse(JSON.parse(stored.publications_json));
  const payload = z.record(z.string(), z.unknown()).parse(JSON.parse(stored.payload_json));
  database.prepare(`INSERT INTO notifications
    (id, actor_id, dedupe_fingerprint, status, seen_count, version, run_id, payload_json, publications_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    legacyId, stored.actor_id, LEGACY_DEDUPE, stored.status, Number(stored.seen_count), Number(stored.version), stored.run_id,
    JSON.stringify({
      ...payload, notificationId: legacyId, dedupeFingerprint: LEGACY_DEDUPE, title,
      summary: "The integrity-check health check reported failed. Durable state is irreplaceable; resolve before starting new work.",
      links: [{ kind: "storage", diagnosticFingerprint: LEGACY_DIAGNOSTIC }],
    }),
    JSON.stringify(publications.map(publication => ({
      ...publication, sourceId: LEGACY_SOURCE, notificationId: legacyId,
      event: { ...publication.event, concern: "integrity-check", state: "failed", diagnosticFingerprint: LEGACY_DIAGNOSTIC },
    }))),
    stored.created_at, stored.updated_at,
  );
  return legacyId;
}
