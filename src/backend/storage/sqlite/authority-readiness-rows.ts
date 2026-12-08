import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, hash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthorityTableNameSchema, RUN_REFERENCES_TABLE } from "../../../models/config/authority.js";
import type { SpanAuthorityReconciliation } from "../../../models/storage/storage-status.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { changeLogBaseline, readAuthorityChanges, validateAuthorityChanges } from "./authority-change-admission.js";
import { currentRowKey, singletonChangeKeys, SingletonImageSchema, type ChangeEntry } from "./authority-change-log.js";
import type { AuthorityCopyInspection } from "./recovery-contracts.js";
import { withReadinessOwnedImage } from "./authority-readiness-image.js";

export type ReadinessFingerprint = Readonly<{ table(name: string): void; row(row: Record<string, unknown>): string }>;
type AuthorityImage = Parameters<typeof changeLogBaseline>[0];
type ReadinessOperations = Readonly<{ baseline: typeof changeLogBaseline; changes: typeof readAuthorityChanges; validate: typeof validateAuthorityChanges }>;
type ImageProof = Readonly<{ digest: string; inspection: AuthorityCopyInspection }>;
type ReconciledSpan = Extract<SpanAuthorityReconciliation, { state: "reconciled" }>;
type SpanInspection = Readonly<{ reconciliation: SpanAuthorityReconciliation; authorityIdentity?: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }> }>;
type ProofScope = { operations: ReadinessOperations; captureOnly?: true; startup?: ReadinessRows; prior?: ReadinessRows; next?: ReadinessRows | null;
  priorImage?: ImageProof; nextImage?: ImageProof; projectionInputsUnchanged?: boolean; priorSpan?: ReconciledSpan; nextSpan?: ReconciledSpan };

const scope = new AsyncLocalStorage<ProofScope>();
let retained: { token: string; rows?: ReadinessRows; image?: ImageProof; span?: ReconciledSpan } | undefined;
const MAX_PROOF_ROWS = 80_000;
const MAX_SCOPED_CHANGES = 1_000;
const SCOPED_TABLES: ReadonlySet<string> = new Set([
  "auth_leases", "exclusive_session_leases", "notification_states", "notifications", "run_requests", "run_search",
  "settings", "settings_snapshots", "worker_pools", "worker_slots",
]);
const PROJECTION_NEUTRAL_TABLES: ReadonlySet<string> = new Set(["run_requests", "settings", "settings_snapshots"]);
const SPAN_INPUT_TABLES = [
  "command_audits", "commands", "deleted_runs", "run_evidence", "run_results", "run_state_facts", "runs", "write_attempts",
] as const;
const RowKeySchema = z.array(z.union([z.string(), z.number()]));
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const RowEvidenceSchema = z.strictObject({ digest: DigestSchema, startCommand: z.boolean() });
const RowProofSchema = z.map(z.string(), RowEvidenceSchema);
const ContentProofSchema = z.strictObject({
  tables: z.map(z.string(), DigestSchema),
  rows: RowProofSchema,
  commands: RowProofSchema,
}).refine(({ rows, commands }) => rows.size + commands.size <= MAX_PROOF_ROWS);
export const ReadinessRowsSchema = z.strictObject({
  position: z.strictObject({ cursor: z.int().nonnegative(), schemaCookie: z.int().nonnegative(), singleton: SingletonImageSchema.strict() }),
  content: ContentProofSchema,
  references: DigestSchema.optional(),
});
export type ReadinessRows = z.infer<typeof ReadinessRowsSchema>;
type RowEvidence = z.infer<typeof RowEvidenceSchema>;
type ContentProof = z.infer<typeof ContentProofSchema>;

function fingerprintValue(value: unknown) {
  if (value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Uint8Array) return { byteLength: value.byteLength, sha256: hash("sha256", value) };
  throw new Error("authority-fingerprint-invalid-value");
}

function fingerprintColumns(keys: string[]) {
  keys.sort();
  const fields: Record<string, ReturnType<typeof fingerprintValue>> = Object.fromEntries(keys.map(key => [key, null]));
  return { keys, fields, sorted: Object.keys(fields).every((key, index) => key === keys[index]) };
}

export function createAuthorityFingerprint() {
  const digest = createHash("sha256");
  let columns: ReturnType<typeof fingerprintColumns> | undefined;
  return {
    table: (name: string) => { columns = undefined; digest.update(canonicalJsonStringify(name)); },
    row: (row: Record<string, unknown>) => {
      const keys = Object.keys(row);
      columns ??= fingerprintColumns(keys);
      if (keys.length !== columns.keys.length) throw new Error("authority-fingerprint-invalid-row");
      for (const key of columns.keys) columns.fields[key] = fingerprintValue(row[key]);
      const encoded = columns.sorted ? JSON.stringify(columns.fields) : canonicalJsonStringify(columns.fields);
      digest.update(encoded);
      return encoded;
    },
    finish: () => digest.digest("hex"),
  };
}

export function withReadinessRows<T extends object>({ token, startup, ownedPath, preserved, operations }:
  Readonly<{ token: string | null | undefined; startup?: ReadinessRows; ownedPath?: string; preserved?: readonly string[]; operations: ReadinessOperations }>,
  inspect: () => T, accept: (report: T) => boolean): T & { proofToken?: string } {
  if (token === undefined) return withReadinessOwnedImage(ownedPath, preserved, inspect);
  const previous = retained !== undefined && retained.token === token ? retained : undefined;
  const state: ProofScope = { operations, startup, prior: previous === undefined ? startup : previous.rows, priorImage: previous?.image, priorSpan: previous?.span };
  const report = scope.run(state, () => withReadinessOwnedImage(ownedPath, preserved, inspect));
  if (((state.next ?? state.nextImage) === undefined) || !accept(report)) return report;
  const proofToken = randomUUID();
  retained = { token: proofToken, rows: state.next ?? undefined, image: state.nextImage, span: state.nextSpan };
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

function sameSpanInputs(prior: ReadinessRows | undefined, next: ReadinessRows | null | undefined): boolean {
  if (prior === undefined || next === undefined || next === null || prior.position.schemaCookie !== next.position.schemaCookie) return false;
  return SPAN_INPUT_TABLES.every(table => {
    const digest = prior.content.tables.get(table);
    return digest !== undefined && digest === next.content.tables.get(table);
  });
}

export function inspectReadinessSpans(inspection: AuthorityCopyInspection | undefined, preserved: readonly string[] | undefined,
  reconcile: () => SpanInspection): SpanInspection {
  const state = scope.getStore();
  if (state === undefined || inspection === undefined || (preserved?.length ?? 0) > 0) return reconcile();
  const { authorityGeneration, authorityContentFingerprint } = inspection;
  const result = state.priorSpan !== undefined && sameSpanInputs(state.prior, state.next)
    ? { reconciliation: state.priorSpan, authorityIdentity: { authorityGeneration, authorityContentFingerprint } }
    : reconcile();
  if (result.reconciliation.state === "reconciled") state.nextSpan = result.reconciliation;
  return result;
}

function readPosition(database: AuthorityImage, { baseline }: ReadinessOperations): ReadinessRows["position"] {
  const { cursor, schemaCookie, singleton } = baseline(database);
  return { cursor, schemaCookie, singleton };
}

const rowId = (table: string, rowKey: readonly (number | string)[]): string => `${table}\0${JSON.stringify(rowKey)}`;

function collectContent(fingerprint: ReadinessFingerprint, provedCommands?: ContentProof["commands"]) {
  const tables = new Map<string, string>(), rows = new Map<string, RowEvidence>(), commands = provedCommands ?? new Map<string, RowEvidence>();
  let stable: { table: string; digest: ReturnType<typeof createHash> } | undefined;
  let scoped: { table: string; key: readonly string[]; entries: ContentProof["rows"] } | undefined;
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
        const entries = table === "commands" ? (provedCommands === undefined ? commands : undefined) : SCOPED_TABLES.has(table) ? rows : undefined;
        if (entries !== undefined) scoped = { table, key: currentRowKey(AuthorityTableNameSchema.parse(table)), entries };
        if (table === "commands" || (scoped === undefined && table !== "database_states")) stable = { table, digest: createHash("sha256") };
      },
      row(row: Record<string, unknown>): string {
        const encoded = fingerprint.row(row);
        stable?.digest.update(encoded);
        if (scoped !== undefined && rows.size + commands.size <= MAX_PROOF_ROWS) {
          const id = rowId(scoped.table, RowKeySchema.parse(scoped.key.map(column => row[column])));
          if (scoped.entries.has(id)) throw new Error("authority-readiness-duplicate-row-key");
          scoped.entries.set(id, { digest: hash("sha256", encoded), startCommand: scoped.table === "commands" && row.family === "start" });
        }
        return encoded;
      },
    },
    finish(): ContentProof | undefined {
      flush();
      return rows.size + commands.size > MAX_PROOF_ROWS ? undefined : { tables, rows, commands };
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
  return entry !== undefined && entry.op !== "delete" && (entry.table !== "settings_snapshots" || entry.op === "insert")
    && (entry.table !== "commands" || (entry.op === "insert" && row.startCommand));
}

function coversRowChanges(prior: ContentProof["rows"], next: ContentProof["rows"], logged: ReadonlyMap<string, ChangeEntry>): boolean {
  for (const [id, row] of prior) {
    if (row.digest === next.get(id)?.digest) continue;
    if (id.startsWith("commands\0") || id.startsWith("settings_snapshots\0") || !logged.has(id)) return false;
  }
  for (const [id, row] of next) {
    if (row.digest === prior.get(id)?.digest) continue;
    if (!validatesNewRow(logged.get(id), row)) return false;
  }
  return true;
}

function changesCoverRows(prior: ContentProof, next: ContentProof, entries: readonly ChangeEntry[]): boolean {
  for (const [table, digest] of prior.tables) if (table !== "commands" && digest !== next.tables.get(table)) return false;
  const logged = new Map(entries.map(entry => [rowId(entry.table, entry.rowKey), entry]));
  const commandsMatch = prior.tables.get("commands") === next.tables.get("commands");
  return (commandsMatch || prior.commands !== next.commands && coversRowChanges(prior.commands, next.commands, logged))
    && coversRowChanges(prior.rows, next.rows, logged);
}

export function validateReadinessRows(database: AuthorityImage, fingerprint: ReadinessFingerprint,
  { full, scan, workbookPayloads }: Readonly<{ full: (fingerprint?: ReadinessFingerprint) => void; scan: (fingerprint: ReadinessFingerprint) => void; workbookPayloads: boolean }>): boolean {
  const state = scope.getStore();
  if (state === undefined || workbookPayloads && state.captureOnly !== true) return false;
  const position = readPosition(database, state.operations), entries = loggedChanges(database, state, position);
  const provedCommands = entries?.every(entry => entry.table !== "commands") ? state.prior?.content.commands : undefined;
  const collector = collectContent(fingerprint, provedCommands);
  if (entries === undefined) full(collector.fingerprint);
  else scan(collector.fingerprint);
  let content = collector.finish();
  if (entries !== undefined) {
    if (state.prior !== undefined && content !== undefined && changesCoverRows(state.prior.content, content, entries)) {
      const touchesSettings = entries.some(entry => entry.table === "settings" || entry.table === "settings_snapshots");
      state.operations.validate(database, entries, touchesSettings ? ["family:settings"] : []);
      state.projectionInputsUnchanged = entries.every(entry => PROJECTION_NEUTRAL_TABLES.has(entry.table));
    } else {
      full();
      if (provedCommands !== undefined) content = undefined;
    }
  }
  state.next = content === undefined ? null : { position, content };
  return true;
}

export function confirmReadinessProjections(readReferences: () => Iterable<Record<string, unknown>>): boolean {
  const state = scope.getStore();
  if (state === undefined || state.next === undefined || state.next === null) return false;
  const digest = createHash("sha256");
  for (const row of readReferences()) digest.update(JSON.stringify(row));
  const references = digest.digest("hex");
  state.next.references = references;
  return state.projectionInputsUnchanged === true && state.prior?.references === references;
}

export function captureProvedReadinessRows(database: AuthorityImage, scan: (fingerprint: ReadinessFingerprint) => void): void {
  const state = scope.getStore();
  if (state === undefined) return;
  const collector = collectContent(createAuthorityFingerprint()), position = readPosition(database, state.operations);
  scan(collector.fingerprint);
  const content = collector.finish();
  state.next = content === undefined ? null : { position, content };
}
