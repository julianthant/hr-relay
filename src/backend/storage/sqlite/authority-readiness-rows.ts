import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, hash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthorityTableNameSchema, RUN_REFERENCES_TABLE } from "../../../models/config/authority.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { byteAwareRow } from "./assistant-attachments.js";
import type { changeLogBaseline, readAuthorityChanges, validateAuthorityChanges } from "./authority-change-admission.js";
import { currentRowKey, singletonChangeKeys, SingletonImageSchema, type ChangeEntry } from "./authority-change-log.js";
import type { AuthorityCopyInspection } from "./recovery-contracts.js";

export type ReadinessFingerprint = Readonly<{ table(name: string): void; row(row: Record<string, unknown>): string }>;
type AuthorityImage = Parameters<typeof changeLogBaseline>[0];
type ReadinessOperations = Readonly<{ baseline: typeof changeLogBaseline; changes: typeof readAuthorityChanges; validate: typeof validateAuthorityChanges }>;
type ImageProof = Readonly<{ digest: string; inspection: AuthorityCopyInspection }>;
type ProofScope = { operations: ReadinessOperations; captureOnly?: true; startup?: ReadinessRows; prior?: ReadinessRows; next?: ReadinessRows | null; priorImage?: ImageProof; nextImage?: ImageProof };

const scope = new AsyncLocalStorage<ProofScope>();
let retained: { token: string; rows?: ReadinessRows; image?: ImageProof } | undefined;
const MAX_PROOF_ROWS = 80_000;
const MAX_SCOPED_CHANGES = 1_000;
const SCOPED_TABLES: ReadonlySet<string> = new Set([
  "auth_leases", "exclusive_session_leases", "notification_states", "notifications", "run_requests", "worker_pools", "worker_slots",
]);
const RowKeySchema = z.array(z.union([z.string(), z.number()]));
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const RowEvidenceSchema = z.strictObject({ digest: DigestSchema, startCommand: z.boolean() });
const ContentProofSchema = z.strictObject({
  tables: z.map(z.string(), DigestSchema),
  rows: z.map(z.string(), RowEvidenceSchema).refine(rows => rows.size <= MAX_PROOF_ROWS),
});
export const ReadinessRowsSchema = z.strictObject({
  position: z.strictObject({ cursor: z.int().nonnegative(), schemaCookie: z.int().nonnegative(), singleton: SingletonImageSchema.strict() }),
  content: ContentProofSchema,
});
export type ReadinessRows = z.infer<typeof ReadinessRowsSchema>;
type RowEvidence = z.infer<typeof RowEvidenceSchema>;
type ContentProof = z.infer<typeof ContentProofSchema>;

const FingerprintRowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null(), z.instanceof(Uint8Array)]));

export function createAuthorityFingerprint() {
  const digest = createHash("sha256");
  return {
    table: (name: string) => { digest.update(canonicalJsonStringify(name)); },
    row: (row: Record<string, unknown>) => {
      const encoded = canonicalJsonStringify(byteAwareRow(FingerprintRowSchema.parse(row)));
      digest.update(encoded);
      return encoded;
    },
    finish: () => digest.digest("hex"),
  };
}

export function withReadinessRows<T extends object>({ token, startup, operations }:
  Readonly<{ token: string | null | undefined; startup?: ReadinessRows; operations: ReadinessOperations }>,
  inspect: () => T, accept: (report: T) => boolean): T & { proofToken?: string } {
  if (token === undefined) return inspect();
  const previous = retained !== undefined && retained.token === token ? retained : undefined;
  const state: ProofScope = { operations, startup, prior: previous === undefined ? startup : previous.rows, priorImage: previous?.image };
  const report = scope.run(state, inspect);
  if (((state.next ?? state.nextImage) === undefined) || !accept(report)) return report;
  const proofToken = randomUUID();
  retained = { token: proofToken, rows: state.next ?? undefined, image: state.nextImage };
  return { ...report, proofToken };
}

export function inspectReadinessImage({ startup, digest, verify, inspect, seed }: Readonly<{
  startup?: ImageProof; digest: () => string | undefined; verify: () => void; inspect: () => AuthorityCopyInspection; seed: () => void;
}>): AuthorityCopyInspection {
  const state = scope.getStore();
  const observed = startup === undefined && state === undefined ? undefined : digest();
  if (observed !== undefined && state?.priorImage?.digest === observed) {
    verify();
    state.next = state.prior;
    state.nextImage = state.priorImage;
    return state.priorImage.inspection;
  }
  let inspection: AuthorityCopyInspection;
  if (observed !== undefined && startup?.digest === observed) {
    verify();
    if (state?.startup === undefined) seed();
    else state.next = state.startup;
    inspection = startup.inspection;
  } else inspection = inspect();
  if (state !== undefined && observed !== undefined) state.nextImage = { digest: observed, inspection };
  return inspection;
}

export function captureStartupRows<T>(operations: ReadinessOperations, inspect: () => T, seed: () => void): { result: T; rows: ReadinessRows | undefined } {
  const state: ProofScope = { operations, captureOnly: true };
  const result = scope.run(state, () => {
    const verified = inspect();
    if (state.next === undefined) seed();
    return verified;
  });
  return { result, rows: state.next ?? undefined };
}

function readPosition(database: AuthorityImage, { baseline }: ReadinessOperations): ReadinessRows["position"] {
  const { cursor, schemaCookie, singleton } = baseline(database);
  return { cursor, schemaCookie, singleton };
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

function loggedChanges(database: AuthorityImage, state: ProofScope, to: ReadinessRows["position"]): readonly ChangeEntry[] | undefined {
  const { prior, operations } = state;
  if (prior === undefined) return undefined;
  const from = prior.position, count = to.cursor - from.cursor;
  if (from.schemaCookie !== to.schemaCookie || count < 0 || count > MAX_SCOPED_CHANGES
    || singletonChangeKeys(from.singleton, to.singleton).length !== 0) return undefined;
  const entries = operations.changes(database, from.cursor, MAX_SCOPED_CHANGES + 1);
  if (entries.length !== count || entries.some((entry, index) => entry.seq !== from.cursor + index + 1
    || (entry.table !== RUN_REFERENCES_TABLE && entry.table !== "commands" && !SCOPED_TABLES.has(entry.table)))) return undefined;
  return entries;
}

function validatesNewRow(entry: ChangeEntry | undefined, row: RowEvidence): boolean {
  return entry !== undefined && entry.op !== "delete" && (entry.table !== "commands" || (entry.op === "insert" && row.startCommand));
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
    if (!validatesNewRow(logged.get(id), row)) return false;
  }
  return true;
}

export function validateReadinessRows(database: AuthorityImage, fingerprint: ReadinessFingerprint,
  { full, scan, workbookPayloads }: Readonly<{ full: (fingerprint?: ReadinessFingerprint) => void; scan: (fingerprint: ReadinessFingerprint) => void; workbookPayloads: boolean }>): boolean {
  const state = scope.getStore();
  if (state === undefined || workbookPayloads && state.captureOnly !== true) return false;
  const position = readPosition(database, state.operations), entries = loggedChanges(database, state, position);
  const collector = collectContent(fingerprint);
  if (entries === undefined) full(collector.fingerprint);
  else scan(collector.fingerprint);
  const content = collector.finish();
  if (entries !== undefined) {
    if (state.prior !== undefined && content !== undefined && changesCoverRows(state.prior.content, content, entries)) state.operations.validate(database, entries, []);
    else full();
  }
  state.next = content === undefined ? null : { position, content };
  return true;
}

export function captureProvedReadinessRows(database: AuthorityImage, scan: (fingerprint: ReadinessFingerprint) => void): void {
  const state = scope.getStore();
  if (state === undefined) return;
  const collector = collectContent(createAuthorityFingerprint()), position = readPosition(database, state.operations);
  scan(collector.fingerprint);
  const content = collector.finish();
  state.next = content === undefined ? null : { position, content };
}
