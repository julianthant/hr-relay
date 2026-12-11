import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { runtimeProfiles } from "../../../../models/config/define-runtime-isolation.js";
import type { FileIdentitySchema } from "../../../../models/storage/file-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { RuntimeLifetimeLock } from "../../admission/lifetime-lock.js";
import { sameDirectory, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import type { AuthorityDatabase } from "../authority-database.js";
import type { SingletonImage } from "../authority-change-log.js";
import { createDashboardSnapshotQuery } from "../authority-dashboard-snapshot.js";
import { type AuthorityDatabaseOpenModeSchema, readIntPragma, readTextPragma } from "../authority-connection.js";
import { historyArchivePath } from "../isolated-history-store.js";
import { validateExternalQuerySources, withOwnReadSnapshot } from "./read-snapshots.js";
import type { SessionReader } from "./session.js";

const SQLITE_DEFAULT_AUTOCHECKPOINT_PAGES = 1000;

type LanePosition = Readonly<{ cursor: number; schemaCookie: number; singleton: SingletonImage }>;
type LaneProof = Readonly<{ digest?: string; position?: LanePosition }>;

export type HistoryLaneState = {
  reader?: AuthorityDatabase;
  owner?: AuthorityDatabase;
  readLanePosition?: LanePosition;
  cursorOffset: number;
  checkpointCustodians: number;
  readSources: Set<symbol>;
};

export type ReadLaneArchive = Readonly<{
  path: string;
  identity: Readonly<z.infer<typeof FileIdentitySchema>>;
  cursorOffset: number;
}>;

export type HistoryReader = Readonly<{
  database: AuthorityDatabase;
  state: Pick<HistoryLaneState, "cursorOffset" | "owner">;
  exec: DatabaseSync["exec"];
  attach(path: string, mode?: "validate"): number;
}>;

export type HistoryLaneConnection = Readonly<{
  state: HistoryLaneState;
  database: AuthorityDatabase;
  admission(): RuntimeAdmission;
  path(): string;
  fileIdentity(): DirectoryIdentity | undefined;
  openMode(): z.infer<typeof AuthorityDatabaseOpenModeSchema>;
  assertOpen(): void;
  openReader(mode: "dashboard-history" | "read-lane-history", proof: LaneProof | undefined): HistoryReader;
  openObservedReader(mode: "dashboard-history" | "read-lane-history", proof: LaneProof | undefined): Promise<HistoryReader>;
  startupProof(): Readonly<{ digest: string; position: LanePosition }> | undefined;
  exec: DatabaseSync["exec"];
  prepare: DatabaseSync["prepare"];
  nativeOpen(): boolean;
  writableWal(): boolean;
  createTimelineQuery(): ReturnType<typeof createDashboardSnapshotQuery>;
}>;

function digestProof(proof: ReturnType<HistoryLaneConnection["startupProof"]>): LaneProof | undefined {
  return proof === undefined ? undefined : { digest: proof.digest };
}

type DashboardHistoryConnection = Pick<HistoryLaneConnection, "state" | "admission" | "assertOpen" | "database" | "openReader" | "openObservedReader" | "startupProof">;

function dashboardHistoryArchive(connection: DashboardHistoryConnection): AuthorityDatabase | string {
  const { state, database } = connection;
  const owner = connection.admission();
  owner.assertProfileRuntime();
  if (state.reader !== undefined) return state.reader;
  if (!(owner.lifetime instanceof RuntimeLifetimeLock) || owner.lifetime.port === runtimeProfiles.production.lockPort) return database;
  const path = historyArchivePath(owner.stateRoot);
  return fileStatus(path, true) === undefined ? database : path;
}

function attachDashboardHistory(connection: DashboardHistoryConnection, reader: HistoryReader, path: string): AuthorityDatabase {
  const { state, database } = connection;
  try {
    reader.exec("PRAGMA query_only=OFF; PRAGMA trusted_schema=OFF");
    reader.state.cursorOffset = reader.attach(path);
    reader.state.owner = database;
    state.reader = reader.database;
    return reader.database;
  } catch (error) { reader.database.close(); throw error; }
}

function dashboardHistory(connection: DashboardHistoryConnection): AuthorityDatabase {
  const archive = dashboardHistoryArchive(connection);
  if (typeof archive !== "string") return archive;
  return attachDashboardHistory(connection, connection.openReader("dashboard-history", digestProof(connection.startupProof())), archive);
}

async function prepareDashboardHistory(connection: DashboardHistoryConnection): Promise<AuthorityDatabase> {
  const archive = dashboardHistoryArchive(connection);
  if (typeof archive !== "string") return archive;
  const reader = await connection.openObservedReader("dashboard-history", digestProof(connection.startupProof()));
  try { connection.admission().assertProfileRuntime(); connection.assertOpen(); }
  catch (error) { reader.database.close(); throw error; }
  const attached = connection.state.reader;
  if (attached === undefined) return attachDashboardHistory(connection, reader, archive);
  reader.database.close();
  return attached;
}

function assertLaneArchive(archive: ReadLaneArchive): void {
  const status = fileStatus(archive.path);
  if (!status.isFile() || BigInt(status.nlink) !== 1n || privatePathRejects(archive.path, status, "group-write")
    || !sameDirectory({ device: String(status.dev), inode: String(status.ino) }, archive.identity)) throw new Error("read-lane-history-source-changed");
}

function readLaneHistory(
  connection: Pick<HistoryLaneConnection, "state" | "admission" | "database" | "openReader" | "assertOpen" | "openMode">,
  archive: ReadLaneArchive | undefined,
): AuthorityDatabase {
  connection.assertOpen();
  const { state, database } = connection;
  const owner = connection.admission();
  owner.assertProfileRuntime();
  if (connection.openMode() !== "dashboard-read-worker-read-only-no-migrate" || state.owner !== undefined) throw new Error("read-lane-history-owner-required");
  if (archive === undefined) return database;
  if (state.reader !== undefined) throw new Error("read-lane-history-already-attached");
  if (archive.path !== historyArchivePath(owner.stateRoot)) throw new Error("read-lane-history-path-refused");
  assertLaneArchive(archive);
  const reader = connection.openReader("read-lane-history", state.readLanePosition === undefined ? undefined : { position: state.readLanePosition });
  try {
    reader.state.cursorOffset = reader.attach(archive.path, "validate");
    reader.exec("PRAGMA history.cache_size=-2000; PRAGMA history.mmap_size=0");
    assertLaneArchive(archive);
    if (reader.state.cursorOffset !== archive.cursorOffset) throw new Error("read-lane-history-cursor-mismatch");
    reader.state.owner = database;
    state.reader = reader.database;
    return reader.database;
  } catch (error) { reader.database.close(); throw error; }
}

function createReadLaneTimelineQuery(
  connection: Pick<HistoryLaneConnection, "state" | "openMode" | "createTimelineQuery">,
): ReturnType<typeof createDashboardSnapshotQuery> {
  if (connection.openMode() !== "dashboard-read-worker-read-only-no-migrate" || connection.state.owner !== undefined) throw new Error("read-lane-native-owner-required");
  return connection.createTimelineQuery();
}

function holdCheckpointCustody(
  connection: Pick<HistoryLaneConnection, "state" | "assertOpen" | "exec" | "nativeOpen">,
): () => void {
  connection.assertOpen();
  if (connection.state.checkpointCustodians++ === 0) connection.exec("PRAGMA wal_autocheckpoint=0");
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--connection.state.checkpointCustodians === 0 && connection.nativeOpen()) {
      connection.exec(`PRAGMA wal_autocheckpoint=${String(SQLITE_DEFAULT_AUTOCHECKPOINT_PAGES)}`);
    }
  };
}

function autoCheckpointPages(connection: Pick<HistoryLaneConnection, "assertOpen" | "prepare">): number {
  connection.assertOpen();
  return z.strictObject({ wal_autocheckpoint: z.number().int() }).parse(connection.prepare("PRAGMA wal_autocheckpoint").get()).wal_autocheckpoint;
}

function timelineCursorOffset(connection: Pick<HistoryLaneConnection, "assertOpen" | "state">): number {
  connection.assertOpen();
  return connection.state.cursorOffset;
}

function assertOpenedByExclusive(
  connection: Pick<HistoryLaneConnection, "assertOpen" | "admission" | "path">, admission: RuntimeAdmission,
): void {
  if (connection.admission() !== admission) throw new Error("authority-database-owner-mismatch");
  connection.assertOpen(); admission.checks.assertExclusive(); admission.checks.assertAuthorityDatabase(connection.path());
  if (resolve(connection.path()) !== join(admission.stateRoot, "state.db")) throw new Error("authority-database-owner-mismatch");
}

function assertDashboardReadSource(
  connection: Pick<HistoryLaneConnection, "assertOpen" | "admission" | "path" | "fileIdentity" | "writableWal">,
  admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>,
): void {
  connection.assertOpen();
  admission.assertProfileRuntime();
  const openedFileIdentity = connection.fileIdentity();
  if (admission !== connection.admission() || resolve(connection.path()) !== join(admission.stateRoot, "state.db")
    || openedFileIdentity === undefined || !sameDirectory(openedFileIdentity, identity)
    || !connection.writableWal()) throw new Error("dashboard-background-source-mismatch");
}

function retainDashboardReadSource(
  connection: HistoryLaneConnection, admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>,
): () => void {
  assertDashboardReadSource(connection, admission, identity);
  const reader = Symbol();
  connection.state.readSources.add(reader);
  return () => { connection.state.readSources.delete(reader); };
}

export function bindHistoryLaneConnection(session: SessionReader<"admission" | "assertOpen" | "database" | "historyLanes" | "nativeClosureState" | "openHistoryReader" | "openObservedHistoryReader" | "openMode" | "openedFileIdentity" | "owner" | "path" | "readSnapshotConnection">): HistoryLaneConnection {
  return {
    get state() { return session().historyLanes; },
    get database() { return session().owner; },
    admission: () => session().admission,
    path: () => session().path,
    fileIdentity: () => session().openedFileIdentity,
    openMode: () => session().openMode,
    assertOpen: () => session().assertOpen(),
    openReader: (mode, proof) => session().openHistoryReader(mode, proof),
    openObservedReader: (mode, proof) => session().openObservedHistoryReader(mode, proof),
    startupProof: () => {
      const owner = session().nativeClosureState.startupOwner;
      return owner === undefined ? undefined : { digest: owner.digest, position: owner.position };
    },
    exec: sql => session().database.exec(sql),
    prepare: sql => session().database.prepare(sql),
    nativeOpen: () => session().database.isOpen,
    writableWal: () => readIntPragma(session().database, "query_only") === 0 && readTextPragma(session().database, "journal_mode") === "wal",
    createTimelineQuery: () => createDashboardSnapshotQuery(session().database, session().admission.profileBinding, read => withOwnReadSnapshot(session().readSnapshotConnection, () => {
      validateExternalQuerySources(session().readSnapshotConnection, "original");
      return read();
    })),
  };
}

export function bindHistory(session: SessionReader<"historyLaneConnection">) {
  return {
    dashboardHistory: (): AuthorityDatabase => dashboardHistory(session().historyLaneConnection),
    prepareDashboardHistory: (): Promise<AuthorityDatabase> => prepareDashboardHistory(session().historyLaneConnection),
    readLaneHistory: (archive: ReadLaneArchive | undefined): AuthorityDatabase => readLaneHistory(session().historyLaneConnection, archive),
    createReadLaneTimelineQuery: (): ReturnType<typeof createDashboardSnapshotQuery> => createReadLaneTimelineQuery(session().historyLaneConnection),
    holdCheckpointCustody: (): () => void => holdCheckpointCustody(session().historyLaneConnection),
    autoCheckpointPages: (): number => autoCheckpointPages(session().historyLaneConnection),
    timelineCursorOffset: (): number => timelineCursorOffset(session().historyLaneConnection),
    assertOpenedByExclusive: (admission: RuntimeAdmission): void => {
      assertOpenedByExclusive(session().historyLaneConnection, admission);
  },
    dashboardStartupPosition: (admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>): LanePosition | undefined => {
      const connection = session().historyLaneConnection;
      assertDashboardReadSource(connection, admission, identity);
      return connection.startupProof()?.position;
    },
    retainDashboardReadSource: (admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>): () => void => retainDashboardReadSource(session().historyLaneConnection, admission, identity),
  } as const;
}
