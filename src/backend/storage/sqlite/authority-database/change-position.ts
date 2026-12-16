import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AuthorityTableNameSchema, CHANGE_LOG_TABLE, type AuthorityTableName } from "../../../../models/config/authority.js";
import { CHANGE_LOG_PAGE_ENTRIES, CHANGE_LOG_RETAINED_ENTRIES, type ChangeLogReader, readAuthorityChanges, changeLogHighWater } from "../authority-change-admission.js";
import { AuthorityMetaSchema, type MetaRowSchema, readIntPragma, readMetaRow } from "../authority-connection.js";
import { observeSnapshotReads, validateExternalQuerySources, withReadSnapshot } from "./read-snapshots.js";
import type { SessionReader } from "./session.js";

type CapturedChangeKey = Readonly<{ changeLogSeq: number; schemaCookie: number }>;

export type ChangePositionState = {
  reader?: ChangeLogReader;
  polled?: Readonly<{ dataVersion: number; key: CapturedChangeKey }>;
};

export type ChangePositionConnection = Readonly<{
  state: ChangePositionState;
  assertOpen(): void;
  nativeOpen(): boolean;
  inTransaction(): boolean;
  mode(): "read" | "authority" | "projection" | undefined;
  highWater(): number;
  schemaCookie(): number;
  dataVersion(): number;
  prepare: DatabaseSync["prepare"];
  readChanges: (after: number, limit: number) => ReturnType<typeof readAuthorityChanges>;
  readMetaRow(): z.infer<typeof MetaRowSchema>;
  readSnapshot<T>(read: () => T): T;
  validateChanges(interrupt?: () => void): void;
  capturedKey(): CapturedChangeKey;
  pollCapturedKey(): CapturedChangeKey;
  temporaryProjectionChanges(): number;
}>;

type ChangeEntry = ReturnType<typeof readAuthorityChanges>[number];

function changeLogIntervalClear(
  connection: Pick<ChangePositionConnection, "prepare">, cursor: number, through: number, selected: string,
): boolean {
  if (cursor === through) return true;
  const first = z.strictObject({ seq: z.number().int().positive().nullable() }).parse(
    connection.prepare(`SELECT min(seq) AS seq FROM ${CHANGE_LOG_TABLE}`).get()).seq;
  if (through <= cursor || (first ?? through + 1) > cursor + 1) return false;
  const present = z.strictObject({ n: z.number().int().nonnegative() }).parse(
    connection.prepare(`SELECT count(*) AS n FROM ${CHANGE_LOG_TABLE} WHERE seq > ? AND seq <= ?`).get(cursor, through)).n;
  return present === through - cursor
    && connection.prepare(`SELECT 1 FROM ${CHANGE_LOG_TABLE} WHERE seq > ? AND table_name IN (SELECT value FROM json_each(?)) LIMIT 1`).get(cursor, selected) === undefined;
}

function isSettingsCommandChange(change: ChangeEntry): boolean {
  if (change.table !== "commands" && change.table !== "command_audits") return false;
  const settingsImages = change.keys.filter(key => key === "family:settings").length;
  if (change.keys.some(key => key.startsWith("run:"))) return false;
  return change.op === "insert" ? settingsImages === 1
    : change.table === "commands" && change.op === "update" && settingsImages === 2;
}

export function runRowsChangeIntervalClear(connection: Pick<ChangePositionConnection, "prepare">, cursor: number, through: number): boolean {
  return changeLogIntervalClear(connection, cursor, through, JSON.stringify(["runs"]));
}

export function calendarChangeIntervalClear(readChanges: ChangePositionConnection["readChanges"], from: number, through: number): boolean {
  const count = through - from;
  if (count === 0) return true;
  if (count < 0 || count > 256) return false;
  const changes = readChanges(from, count);
  return changes.length === count && changes.every((change, index) => {
    if (change.seq !== from + index + 1) return false;
    if (change.table === "settings" || change.table === "notification_states") return change.op === "update";
    if (change.table === "settings_snapshots") return change.op === "insert";
    return isSettingsCommandChange(change);
  });
}

export function getMeta(connection: Pick<ChangePositionConnection, "assertOpen" | "readMetaRow">) {
  connection.assertOpen();
  const row = connection.readMetaRow();
  return AuthorityMetaSchema.parse({
    schemaVersion: row.schema_version,
    installationId: row.installation_id,
    profileId: row.profile_id,
    authorityGeneration: row.authority_generation,
    updatedAt: row.updated_at,
  });
}

export function rawChangeKey(connection: Pick<ChangePositionConnection, "prepare" | "readMetaRow" | "dataVersion">) {
  const totalChanges = z.strictObject({ count: z.number().int().nonnegative() }).parse(connection.prepare("SELECT total_changes() AS count").get()).count;
  return { authorityGeneration: connection.readMetaRow().authority_generation, dataVersion: connection.dataVersion(), totalChanges };
}

export function changeKey(connection: Pick<ChangePositionConnection, "assertOpen" | "prepare" | "readMetaRow" | "dataVersion" | "temporaryProjectionChanges">) {
  connection.assertOpen();
  const key = rawChangeKey(connection);
  return Object.freeze({ ...key, totalChanges: key.totalChanges - connection.temporaryProjectionChanges() });
}

function capturedChangeKey(connection: Pick<ChangePositionConnection, "assertOpen" | "highWater" | "schemaCookie">): CapturedChangeKey {
  connection.assertOpen();
  return Object.freeze({ changeLogSeq: connection.highWater(), schemaCookie: connection.schemaCookie() });
}

function pollCapturedChangeKey(connection: Pick<ChangePositionConnection,
  "state" | "assertOpen" | "nativeOpen" | "inTransaction" | "capturedKey" | "dataVersion" | "highWater" | "schemaCookie">): CapturedChangeKey {
  if (!connection.nativeOpen()) throw new Error("authority database is closed");
  if (connection.inTransaction()) return connection.capturedKey();

  const dataVersion = connection.dataVersion();
  const changeLogSeq = connection.highWater();
  const schemaCookie = connection.schemaCookie();
  const previous = connection.state.polled;
  if (previous?.dataVersion === dataVersion && previous.key.changeLogSeq === changeLogSeq && previous.key.schemaCookie === schemaCookie) {
    return previous.key;
  }
  connection.state.polled = undefined;
  connection.assertOpen();
  const key = Object.freeze({ changeLogSeq, schemaCookie });
  connection.state.polled = { dataVersion, key };
  return key;
}

function readChangeInterval(
  connection: Pick<ChangePositionConnection, "assertOpen" | "mode" | "prepare" | "highWater" | "readChanges">,
  since: number, tables: readonly AuthorityTableName[], ignoreSettingsCommands: boolean,
): Readonly<{ through: number; clear: boolean }> {
  connection.assertOpen();
  if (connection.mode() !== "read") throw new Error("change-interval-read-snapshot-required");
  const through = connection.highWater();
  const selected = z.array(AuthorityTableNameSchema).min(1).parse(tables);
  let clear = changeLogIntervalClear(connection, since, through, JSON.stringify(selected));
  if (!clear && ignoreSettingsCommands && through > since && through - since <= 256) {
    const changes = connection.readChanges(since, through - since);
    const relevant = new Set<string>(selected);
    clear = changes.length === through - since && changes.every((change, index) =>
      change.seq === since + index + 1 && (!relevant.has(change.table) || isSettingsCommandChange(change)));
  }
  return Object.freeze({ through, clear });
}

function trackAuthorityTables(
  connection: Pick<ChangePositionConnection, "mode" | "pollCapturedKey" | "readSnapshot" | "validateChanges" | "highWater" | "schemaCookie" | "prepare">,
  tables: readonly AuthorityTableName[], mode: "validated" | "poll-hint",
): () => number | undefined {
  const selected = JSON.stringify(z.array(AuthorityTableNameSchema).min(1).parse(tables));
  let cursor: number | undefined;
  let revision = 0;
  let schemaCookie: number | undefined;
  return () => {
    if (connection.mode() === "authority" || connection.mode() === "projection") return undefined;
    if (mode === "poll-hint") {
      const key = connection.pollCapturedKey();
      if (cursor === key.changeLogSeq && schemaCookie === key.schemaCookie) return revision;
    }
    return connection.readSnapshot(() => {
      if (mode === "validated") connection.validateChanges();
      const through = connection.highWater();
      if (mode === "poll-hint") {
        const cookie = connection.schemaCookie();
        const uncertain = cursor !== undefined && (cookie !== schemaCookie || through < cursor || through - cursor > 256);
        schemaCookie = cookie;
        if (uncertain) { cursor = through; return ++revision; }
      }
      if (cursor === through) return revision;
      if (cursor !== undefined && !changeLogIntervalClear(connection, cursor, through, selected)) revision += 1;
      cursor = through;
      return revision;
    });
  };
}

function expireRunRevisions(input: Readonly<{
  connection: Pick<ChangePositionConnection, "readChanges">;
  previous: CapturedChangeKey;
  current: CapturedChangeKey;
  revisions: Map<string, number>;
  selected: ReadonlySet<string>;
}>): void {
  const { connection, previous, current, revisions, selected } = input;
  const count = current.changeLogSeq - previous.changeLogSeq;
  if (current.schemaCookie !== previous.schemaCookie || count < 0 || count > CHANGE_LOG_RETAINED_ENTRIES) { revisions.clear(); return; }
  if (count === 0) return;
  const changes = connection.readChanges(previous.changeLogSeq, count);
  if (changes.length !== count) { revisions.clear(); return; }
  for (const change of changes) {
    if (!selected.has(change.table)) continue;
    for (const key of change.keys) {
      if (key.startsWith("run:")) revisions.delete(key.slice(4));
    }
  }
}

function trackAuthorityRuns(
  connection: Pick<ChangePositionConnection, "mode" | "readSnapshot" | "validateChanges" | "capturedKey" | "readChanges">,
  tables: readonly AuthorityTableName[],
): (interrupt?: () => void) => ((id: string) => number) | undefined {
  const selected = new Set<string>(tables);
  const revisions = new Map<string, number>();
  let previous: CapturedChangeKey | undefined;
  let revision = 0;
  const runRevision = (id: string): number => {
    const held = revisions.get(id);
    if (held !== undefined) return held;
    if (revisions.size >= 1024) {
      const oldest = revisions.keys().next().value;
      if (oldest !== undefined) revisions.delete(oldest);
    }
    revisions.set(id, ++revision);
    return revision;
  };
  return (interrupt?: () => void) => {
    if (connection.mode() === "authority" || connection.mode() === "projection") return undefined;
    return connection.readSnapshot(() => {
      connection.validateChanges(interrupt);
      const current = connection.capturedKey();
      if (previous !== undefined) expireRunRevisions({ connection, previous, current, revisions, selected });
      previous = current;
      return runRevision;
    });
  };
}

export function bindChangePositionConnection(session: SessionReader<"assertOpen" | "capturedChangeKey" | "changePosition" | "database" | "nativeClosureState" | "pollCapturedChangeKey" | "readSnapshotConnection" | "readSnapshotState" | "transactionState">): ChangePositionConnection {
  return {
    get state() { return session().changePosition; },
    assertOpen: () => session().assertOpen(),
    nativeOpen: () => !session().nativeClosureState.closed && session().database.isOpen,
    inTransaction: () => session().database.isTransaction,
    mode: () => session().transactionState.mode,
    highWater: () => changeLogHighWater(session().database),
    schemaCookie: () => readIntPragma(session().database, "schema_version"),
    dataVersion: () => readIntPragma(session().database, "data_version"),
    prepare: sql => session().database.prepare(sql),
    readChanges: (after, limit) => readAuthorityChanges(session().database, after, limit),
    readMetaRow: () => readMetaRow(session().database),
    readSnapshot: read => withReadSnapshot(session().readSnapshotConnection, read),
    validateChanges: interrupt => validateExternalQuerySources(session().readSnapshotConnection, "search-rebuild", "all", interrupt),
    capturedKey: () => session().capturedChangeKey(),
    pollCapturedKey: () => session().pollCapturedChangeKey(),
    temporaryProjectionChanges: () => session().readSnapshotState.temporaryProjectionChanges,
  };
}

export function bindChanges(session: SessionReader<"changePositionConnection" | "readSnapshotConnection">) {
  return {
    observeReads: <T>(record: (table: string) => void, read: () => T) => observeSnapshotReads(session().readSnapshotConnection, record, read),
    readChangePage: (since: number) => {
      const connection = session().changePositionConnection;
      if (connection.mode() !== "read") throw new Error("change-page-read-snapshot-required");
      return connection.readChanges(z.int().nonnegative().parse(since), CHANGE_LOG_PAGE_ENTRIES);
    },
    readChangeInterval: (since: number, tables: readonly AuthorityTableName[], ignoreSettingsCommands = false): Readonly<{ through: number; clear: boolean }> => readChangeInterval(session().changePositionConnection, since, tables, ignoreSettingsCommands),
    capturedChangeKey: (): Readonly<{ changeLogSeq: number; schemaCookie: number }> => capturedChangeKey(session().changePositionConnection),
    pollCapturedChangeKey: (): ReturnType<typeof capturedChangeKey> => pollCapturedChangeKey(session().changePositionConnection),
    trackAuthorityTables: (tables: readonly AuthorityTableName[], mode: "validated" | "poll-hint" = "validated"): () => number | undefined => trackAuthorityTables(session().changePositionConnection, tables, mode),
    trackAuthorityRuns: (tables: readonly AuthorityTableName[]): (interrupt?: () => void) => ((id: string) => number) | undefined => trackAuthorityRuns(session().changePositionConnection, tables),
  } as const;
}
