import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, hash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AuthorityTableNameSchema, RUN_REFERENCES_TABLE } from "../../../models/config/authority.js";
import { changeLogBaseline, readAuthorityChanges, validateAuthorityChanges, type ChangeLogReader } from "./authority-change-admission.js";
import { currentRowKey, singletonChangeKeys, type ChangeEntry } from "./authority-change-log.js";

type RowEvidence = Readonly<{ digest: string; startCommand: boolean }>;
type ContentProof = Readonly<{ tables: ReadonlyMap<string, string>; rows: ReadonlyMap<string, RowEvidence> }>;
type ImageProof = Readonly<{ position: ChangeLogReader; content: ContentProof }>;
export type ReadinessFingerprint = Readonly<{ table(name: string): void; row(row: Record<string, unknown>): string }>;
type ProofScope = { prior?: ImageProof; next?: ImageProof };

const scope = new AsyncLocalStorage<ProofScope>();
let retained: { token: string; proof: ImageProof } | undefined;
const MAX_PROOF_ROWS = 80_000;
const MAX_SCOPED_CHANGES = 1_000;
const SCOPED_TABLES: ReadonlySet<string> = new Set([
  "auth_leases", "exclusive_session_leases", "notification_states", "notifications", "run_requests", "worker_pools", "worker_slots",
]);
const RowKeySchema = z.array(z.union([z.string(), z.number()]));

export function withReadinessRows<T extends object>(token: string | null | undefined, inspect: () => T, accept: (report: T) => boolean): T & { proofToken?: string } {
  if (token === undefined) return inspect();
  const state: ProofScope = { prior: retained !== undefined && retained.token === token ? retained.proof : undefined };
  const report = scope.run(state, inspect);
  if (state.next === undefined || !accept(report)) return report;
  const proofToken = randomUUID();
  retained = { token: proofToken, proof: state.next };
  return { ...report, proofToken };
}

const rowId = (table: string, rowKey: readonly (number | string)[]): string => `${table}\0${JSON.stringify(rowKey)}`;

function collectContent(fingerprint: ReadinessFingerprint) {
  const tables = new Map<string, string>(), rows = new Map<string, RowEvidence>();
  let stable: { table: string; digest: ReturnType<typeof createHash> } | undefined;
  let scoped: { table: string; key: readonly string[] } | undefined;
  const flush = () => {
    if (stable !== undefined) tables.set(stable.table, stable.digest.digest("hex"));
  };
  return {
    fingerprint: {
      table(table: string): void {
        flush();
        stable = undefined;
        scoped = undefined;
        fingerprint.table(table);
        if (SCOPED_TABLES.has(table) || table === "commands") scoped = { table, key: currentRowKey(AuthorityTableNameSchema.parse(table)) };
        else if (table !== "database_states") stable = { table, digest: createHash("sha256") };
      },
      row(row: Record<string, unknown>): string {
        const encoded = fingerprint.row(row);
        stable?.digest.update(encoded);
        if (scoped !== undefined && rows.size <= MAX_PROOF_ROWS) {
          const id = rowId(scoped.table, RowKeySchema.parse(scoped.key.map(column => row[column])));
          if (rows.has(id)) throw new Error("authority-readiness-duplicate-row-key");
          rows.set(id, { digest: hash("sha256", encoded), startCommand: scoped.table === "commands" && row.family === "start" });
        }
        return encoded;
      },
    },
    finish(): ContentProof | undefined {
      flush();
      return rows.size > MAX_PROOF_ROWS ? undefined : { tables, rows };
    },
  };
}

function loggedChanges(database: DatabaseSync, prior: ImageProof | undefined, to: ChangeLogReader): readonly ChangeEntry[] | undefined {
  if (prior === undefined) return undefined;
  const from = prior.position, count = to.cursor - from.cursor;
  if (from.schemaCookie !== to.schemaCookie || count < 0 || count > MAX_SCOPED_CHANGES
    || singletonChangeKeys(from.singleton, to.singleton).length !== 0) return undefined;
  const entries = readAuthorityChanges(database, from.cursor, MAX_SCOPED_CHANGES + 1);
  if (entries.length !== count || entries.some((entry, index) => entry.seq !== from.cursor + index + 1
    || (entry.table !== RUN_REFERENCES_TABLE && entry.table !== "commands" && !SCOPED_TABLES.has(entry.table)))) return undefined;
  return entries;
}

function changesCoverRows(prior: ContentProof, next: ContentProof, entries: readonly ChangeEntry[]): boolean {
  for (const [table, digest] of prior.tables) if (digest !== next.tables.get(table)) return false;
  const logged = new Map(entries.map(entry => [rowId(entry.table, entry.rowKey), entry]));
  for (const [id, row] of prior.rows) {
    if (row.digest === next.rows.get(id)?.digest) continue;
    if (id.startsWith("commands\0") || !logged.has(id)) return false;
  }
  for (const [id, row] of next.rows) {
    if (row.digest === prior.rows.get(id)?.digest) continue;
    const entry = logged.get(id);
    if (entry === undefined || entry.op === "delete" || (entry.table === "commands" && (entry.op !== "insert" || !row.startCommand))) return false;
  }
  return true;
}

export function validateReadinessRows(database: DatabaseSync, fingerprint: ReadinessFingerprint,
  { full, scan }: Readonly<{ full: (fingerprint?: ReadinessFingerprint) => void; scan: (fingerprint: ReadinessFingerprint) => void }>): boolean {
  const state = scope.getStore();
  if (state === undefined) return false;
  const position = changeLogBaseline(database), entries = loggedChanges(database, state.prior, position);
  const collector = collectContent(fingerprint);
  if (entries === undefined) full(collector.fingerprint);
  else scan(collector.fingerprint);
  const content = collector.finish();
  if (entries !== undefined) {
    if (state.prior !== undefined && content !== undefined && changesCoverRows(state.prior.content, content, entries)) validateAuthorityChanges(database, entries, []);
    else full();
  }
  state.next = content === undefined ? undefined : { position, content };
  return true;
}

export function captureProvedReadinessRows(database: DatabaseSync, fingerprint: ReadinessFingerprint, scan: (fingerprint: ReadinessFingerprint) => void): void {
  const state = scope.getStore();
  if (state === undefined) return;
  const collector = collectContent(fingerprint), position = changeLogBaseline(database);
  scan(collector.fingerprint);
  const content = collector.finish();
  state.next = content === undefined ? undefined : { position, content };
}
