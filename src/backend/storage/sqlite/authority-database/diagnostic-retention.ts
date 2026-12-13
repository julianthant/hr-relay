import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ArtifactRefSchema, type ArtifactRef } from "../../../../models/artifacts/artifacts.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../../models/trust/diagnostic.js";
import { IsoInstantSchema, RunIdSchema, type IsoInstant } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { inspectArtifactDeletionFile, pendingDiagnosticArtifacts, removeArtifactDeletionFile } from "../../artifacts/content-addressed-artifact-writer.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { readConfinedRun } from "../authority-errors.js";

type DiagnosticRetentionConnection = Readonly<{
  admission: RuntimeAdmission;
  prepare: DatabaseSync["prepare"];
  readRun: AuthorityRepositories["runs"]["get"];
  listWriteIntents: AuthorityRepositories["writeIntents"]["listByRun"];
  readManagedReferences(ref: ArtifactRef): readonly ArtifactRef[];
  readBundle(bundleId: string): DiagnosticBundle | undefined;
  parseBundle(row: unknown): DiagnosticBundle;
  write<T>(work: () => Readonly<{ result: T; changes: number }>): T;
}>;

function evidenceSettled(connection: Pick<DiagnosticRetentionConnection, "readRun" | "listWriteIntents">, runId: string): boolean {
  return readConfinedRun({ runId, keyed: () => connection.readRun(runId), identity: () => false, read: () => {
    const run = connection.readRun(runId);
    if (run === undefined) throw new Error("diagnostic-retention-run-missing");
    return run.lifecycle.state === "terminal" && !connection.listWriteIntents(runId).some(intent => intent.status !== "committed");
  } });
}

function readOwned(connection: Pick<DiagnosticRetentionConnection, "readBundle">, bundleId: string): DiagnosticBundle {
  const current = connection.readBundle(bundleId);
  if (current === undefined || current.retention.kind !== "ordinary") throw new Error("diagnostic-retention-owner-changed");
  return current;
}

function writeBundle(connection: Pick<DiagnosticRetentionConnection, "prepare">, record: DiagnosticBundle): number {
  return sqliteChanges(connection.prepare("UPDATE diagnostic_snapshots SET payload_json=? WHERE id=?")
    .run(canonicalJsonStringify(DiagnosticBundleSchema.parse(record)), record.bundleId).changes);
}

function heldByActivePurge(
  connection: Pick<DiagnosticRetentionConnection, "prepare" | "readRun" | "listWriteIntents">, ref: ArtifactRef, bundleId: string,
): boolean {
  return connection.prepare(`SELECT DISTINCT s.run_id AS runId
      FROM diagnostic_files f JOIN diagnostic_snapshots s ON s.id=f.snapshot_id
      WHERE f.digest=? AND s.id<>? AND json_extract(s.payload_json,'$.availability.state')='purged'`).all(ref.sha256, bundleId)
    .some(row => !evidenceSettled(connection, z.strictObject({ runId: RunIdSchema }).parse(row).runId));
}

function markDiagnosticForPurge(
  connection: Pick<DiagnosticRetentionConnection, "write" | "readRun" | "readBundle" | "listWriteIntents" | "prepare">,
  bundle: DiagnosticBundle, instant: IsoInstant,
): "earlier" | "now" | undefined {
  return connection.write(() => {
    if (!evidenceSettled(connection, bundle.runId)) return { result: undefined, changes: 0 };
    const current = readOwned(connection, bundle.bundleId);
    if (current.availability !== undefined) return { result: "earlier" as const, changes: 0 };
    return { result: "now" as const, changes: writeBundle(connection, { ...current, availability: { state: "purged", at: instant, reason: "retention" } }) };
  });
}

function removePurgeAttachments(
  connection: Pick<DiagnosticRetentionConnection, "admission" | "readManagedReferences" | "prepare" | "readRun" | "listWriteIntents">,
  bundle: DiagnosticBundle, totals: { retainedBytes: number },
): void {
  for (const attachment of bundle.attachments) {
    const ref = ArtifactRefSchema.parse({ id: attachment.artifactId, sha256: attachment.digest, bytes: attachment.byteLength, mediaType: attachment.mediaType });
    const references = [...connection.readManagedReferences(ref), ...pendingDiagnosticArtifacts(connection.admission, false)];
    if (references.some(reference => reference.id === ref.id || reference.sha256 === ref.sha256) || heldByActivePurge(connection, ref, bundle.bundleId)) {
      totals.retainedBytes += ref.bytes;
      continue;
    }
    try { removeArtifactDeletionFile(connection.admission, inspectArtifactDeletionFile(connection.admission, ref)); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  }
}

function removeMarkedDiagnostic(
  connection: DiagnosticRetentionConnection, bundle: DiagnosticBundle, marked: "earlier" | "now", totals: { retainedBytes: number },
): boolean {
  return connection.write(() => {
    if (!evidenceSettled(connection, bundle.runId)) {
      if (marked === "earlier") return { result: false, changes: 0 };
      const { availability: _marker, ...current } = readOwned(connection, bundle.bundleId);
      return { result: false, changes: writeBundle(connection, current) };
    }
    removePurgeAttachments(connection, bundle, totals);
    return { result: true, changes: 0 };
  });
}

export function sweepOrdinaryDiagnostics(connection: DiagnosticRetentionConnection, now: string): Readonly<{ purged: readonly string[]; retainedBytes: number }> {
  const instant = IsoInstantSchema.parse(now);
  const due = connection.prepare("SELECT * FROM diagnostic_snapshots WHERE retention_kind='ordinary' AND purge_after<=? ORDER BY purge_after,id").all(instant);
  const purged: string[] = [];
  const totals = { retainedBytes: 0 };
  for (const raw of due) {
    const bundle = connection.parseBundle(raw);
    const marked = markDiagnosticForPurge(connection, bundle, instant);
    if (marked === undefined) continue;
    if (removeMarkedDiagnostic(connection, bundle, marked, totals)) purged.push(bundle.bundleId);
  }
  return Object.freeze({ purged: Object.freeze(purged), retainedBytes: totals.retainedBytes });
}
