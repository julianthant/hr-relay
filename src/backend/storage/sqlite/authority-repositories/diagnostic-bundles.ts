import { z } from "zod";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../../models/trust/diagnostic.js";
import { pendingDiagnosticArtifacts } from "../../artifacts/content-addressed-artifact-writer.js";
import { ArtifactIdSchema, DiagnosticBundleIdSchema, FingerprintSchema, IsoInstantSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { DiagnosticAttachmentStorageRecordSchema, type DiagnosticAttachmentStorageRecord } from "../storage-records.js";
import { sqliteChanges } from "../authority-connection.js";
import { type AuthorityRepositories, DiagnosticPurgeDispositionSchema } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type DiagnosticBundleConnection = Pick<
  AuthorityConnection,
  "admission" | "afterAuthorityCommit" | "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord"
>;

export function createDiagnosticBundleRepository(connection: DiagnosticBundleConnection): AuthorityRepositories["diagnosticBundles"] {
  const readAttachments = (sql: string, parameter: string): readonly DiagnosticAttachmentStorageRecord[] => {
    const rows = connection.prepare(sql).all(parameter);
    return Object.freeze(rows.map((row) => connection.parseNativeRow("diagnostic_files",row,DiagnosticAttachmentStorageRecordSchema)));
  };
  const insert = (input: unknown, publication?: Readonly<{ publish(): DiagnosticBundle; committed(): void }>) => {
      let record = DiagnosticBundleSchema.parse(input);
      let json = canonicalJsonStringify(record);
      return connection.authorityWrite("diagnostic_snapshots", () => {
        const existing = connection.readRecord("diagnostic_snapshots", record.bundleId, DiagnosticBundleSchema);
        if (existing !== undefined) {
          if (canonicalJsonStringify(existing) !== json) {
            throw new Error(`diagnostic bundle ${record.bundleId} already exists with different content`);
          }
          return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
        }
        if (record.attachments.reduce((total, attachment) => total + attachment.byteLength, 0) > 50 * 1024 * 1024) throw new Error("diagnostic-bundle-size-exceeded");
        if (record.retention.kind === "ordinary") {
          const digests = new Map<string, number>();
          const include = (digest: string, bytes: number) => {
            const prior = digests.get(digest);
            if (prior !== undefined && prior !== bytes) throw new Error("diagnostic-digest-byte-length-mismatch");
            digests.set(digest, bytes);
          };
          for (const raw of connection.prepare(`SELECT f.digest, json_extract(f.payload_json,'$.attachment.byteLength') AS bytes
              FROM diagnostic_files f JOIN diagnostic_snapshots s ON s.id=f.snapshot_id
              WHERE s.retention_kind='ordinary' AND json_extract(s.payload_json,'$.availability.state') IS NOT 'purged'`).all()) {
            const row = z.strictObject({ digest: FingerprintSchema, bytes: z.number().int().nonnegative() }).parse(raw);
            include(row.digest, row.bytes);
          }
          for (const ref of pendingDiagnosticArtifacts(connection.admission)) include(ref.sha256, ref.bytes);
          for (const attachment of record.attachments) include(attachment.digest, attachment.byteLength);
          if ([...digests.values()].reduce((total, bytes) => total + bytes, 0) > 1024 * 1024 * 1024) throw new Error("diagnostic-ordinary-cap-exceeded");
        }
        if (publication !== undefined) {
          const prepared = record;
          record = DiagnosticBundleSchema.parse(publication.publish());
          const comparable = ({ contentDigest: _digest, attachments, ...bundle }: DiagnosticBundle) => ({ ...bundle,
            attachments: attachments.map(({ artifactId: _id, ...attachment }) => attachment) });
          if (canonicalJsonStringify(comparable(prepared)) !== canonicalJsonStringify(comparable(record))) throw new Error("diagnostic-publication-payload-mismatch");
          json = canonicalJsonStringify(record);
          connection.afterAuthorityCommit(publication.committed);
        }
        const result = connection.prepare(`
            INSERT INTO diagnostic_snapshots
              (id, run_id, origin_kind, failure_id, content_digest, retention_kind, purge_after, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
          record.bundleId,
          record.runId,
          record.origin.kind,
          record.origin.kind === "operator-request" ? null : record.origin.failureId,
          record.contentDigest,
          record.retention.kind,
          record.retention.kind === "ordinary" ? record.retention.purgeAfter : null,
          json,
          record.createdAt,
        );
        let changes = sqliteChanges(result.changes);
        for (const attachment of record.attachments) {
          const stored = DiagnosticAttachmentStorageRecordSchema.parse({
            bundleId: record.bundleId,
            attachment,
            createdAt: record.createdAt,
          });
          const inserted = connection.prepare(`
              INSERT INTO diagnostic_files
                (id, snapshot_id, artifact_id, kind, digest, sensitivity, payload_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
            `${record.bundleId}:${attachment.artifactId}`,
            record.bundleId,
            attachment.artifactId,
            attachment.kind,
            attachment.digest,
            attachment.sensitivity,
            canonicalJsonStringify(stored),
            record.createdAt,
          );
          changes += sqliteChanges(inserted.changes);
        }
        return { result: Object.freeze({ state: "inserted" as const, record }), changes };
      });
    };
  return Object.freeze({
    insert: (input: unknown) => insert(input),
    insertPrepared: (input: unknown, publication: Readonly<{ publish(): DiagnosticBundle; committed(): void }>) => insert(input, publication),
    get: (bundleId: string) => connection.readRecord("diagnostic_snapshots", bundleId, DiagnosticBundleSchema),
    listByRun: (runId: string) => {
      const rows = connection.prepare(`
          SELECT * FROM diagnostic_snapshots WHERE run_id = ? ORDER BY created_at, id
        `).all(RunIdSchema.parse(runId));
      return Object.freeze(rows.map((row) => connection.parseNativeRow("diagnostic_snapshots",row,DiagnosticBundleSchema)));
    },
    listAttachments: (bundleId: string) => readAttachments(
      "SELECT * FROM diagnostic_files WHERE snapshot_id = ? ORDER BY id",
      DiagnosticBundleIdSchema.parse(bundleId),
    ),
    findByArtifact: (artifactId: string) => readAttachments(
      "SELECT * FROM diagnostic_files WHERE artifact_id = ? ORDER BY id",
      ArtifactIdSchema.parse(artifactId),
    ),
    listRetentionDue: (now: string) => {
      const rows = connection.prepare(`
          SELECT * FROM diagnostic_snapshots
          WHERE retention_kind = 'ordinary' AND purge_after <= ?
          ORDER BY purge_after, id
        `).all(IsoInstantSchema.parse(now));
      return Object.freeze(rows.map((row) => connection.parseNativeRow("diagnostic_snapshots",row,DiagnosticBundleSchema)));
    },
    purge: (bundleId: string, now: string) => {
      const key = DiagnosticBundleIdSchema.parse(bundleId);
      const instant = IsoInstantSchema.parse(now);
      return connection.authorityWrite("diagnostic_snapshots", () => {
        const existing = connection.readRecord("diagnostic_snapshots", key, DiagnosticBundleSchema);
        if (existing === undefined) {
          return { result: DiagnosticPurgeDispositionSchema.parse("absent"), changes: 0 };
        }
        if (existing.retention.kind !== "ordinary") {
          throw new Error(`diagnostic bundle ${key} is pinned for ${existing.retention.reason} and is never purged by retention`);
        }
        if (Date.parse(existing.retention.purgeAfter) > Date.parse(instant)) {
          throw new Error(`diagnostic bundle ${key} is retained until ${existing.retention.purgeAfter}; refusing to purge it at ${instant}`);
        }
        const attachments = connection.prepare(
          "DELETE FROM diagnostic_files WHERE snapshot_id = ?",
        ).run(key);
        const bundle = connection.prepare(
          "DELETE FROM diagnostic_snapshots WHERE id = ?",
        ).run(key);
        const removed = sqliteChanges(bundle.changes);
        if (removed !== 1) throw new Error(`diagnostic bundle ${key} purge removed ${String(removed)} rows`);
        return {
          result: DiagnosticPurgeDispositionSchema.parse("purged"),
          changes: removed + sqliteChanges(attachments.changes),
        };
      });
    },
  });
}
