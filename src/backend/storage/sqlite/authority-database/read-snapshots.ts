import { observeTables } from "./read-observation.js";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { CHANGE_LOG_TABLE } from "../../../../models/config/authority.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { AuthorityCommandAuditRecordSchema, AuthorityCommandRecordSchema } from "../../../../rules/commands/commands.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { clearOperationProofSlots, outermostOperationProof, revalidateOperationProof, withOperationProof, type OperationProof } from "../../configuration/credential-safe-file.js";
import { admitChangesInterruptibly, changeLogHighWater, CHANGE_LOG_PRUNE_INTERVAL_MS, CHANGE_LOG_RETAINED_ENTRIES,
  readSingletonImage, validateAuthorityStore, type ChangeLogReader } from "../authority-change-admission.js";
import { readIntPragma } from "../authority-connection.js";
import { admittedDamage } from "../native-record-row.js";
import { reproveDamage } from "../authority-run-damage.js";
import { isAdmissionInterruption } from "../authority-change-interruption.js";
import { AuthoritySnapshotChangedError } from "../authority-errors.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { validateHistoryRead } from "../isolated-history-store.js";
import { withNativeRecordReadScope } from "../run-record-row.js";
import type { RunAdmission } from "../run-store-contracts.js";
import type { SearchValidation, TransactionState, WriteMode } from "./transaction-scope.js";

type ProjectionRowReads = {
  admissions: Map<number, RunAdmission>;
  runs: Map<string, RunRecord>;
  commands: Map<string, z.infer<typeof AuthorityCommandRecordSchema>>;
  audits: Map<string, z.infer<typeof AuthorityCommandAuditRecordSchema>>;
  settlements: Map<string, NonNullable<ReturnType<AuthorityRepositories["runResults"]["getSettlement"]>>>;
};

export type ReadSnapshotState = {
  validatedExternalDataVersion: number | undefined;
  snapshotExternalDataVersion: number | undefined;
  projectionRowReads: ProjectionRowReads | undefined;
  lastChangePruneMs: number | undefined;
  temporaryProjectionChanges: number;
};

export type ReadSnapshotConnection = Readonly<{
  database(): DatabaseSync;
  state: ReadSnapshotState;
  transactions: Pick<TransactionState, "depth" | "mode" | "dirty">;
  historyOwner(): ReadSnapshotConnection | undefined;
  withAuthorityReadSnapshot<Result>(read: () => Result): Result;
  authorityGeneration(): number;
  changeReader(): ChangeLogReader | undefined;
  assertOpen(): void;
  assertAdmissionLive(): void;
  isOwnerLost(error: unknown): boolean;
  failNativeClosure(errors: unknown[]): never;
  clock(): Clock;
  beginSlowOperation(name: string): { settled(): void; finish(): void };
  openDelegationSnapshot(): void;
  closeDelegationSnapshot(): void;
  resetLifecycleLookups(): void;
}>;

const HISTORY_SNAPSHOT_ATTEMPTS = 5;
type ErrorMode = "search-rebuild" | "original";

type PeerValidation = Readonly<{ errorMode: ErrorMode; searchValidation: SearchValidation; interrupt: () => void }>;

function validatePeerStore(
  connection: Pick<ReadSnapshotConnection, "database" | "state" | "changeReader">, { errorMode, searchValidation, interrupt }: PeerValidation,
): void {
  const { state } = connection;
  const database = connection.database();
  const observed = readIntPragma(database, "data_version");
  const reader = connection.changeReader();
  if (observed === state.validatedExternalDataVersion && observed === state.snapshotExternalDataVersion && reader?.failed === undefined) return;
  state.validatedExternalDataVersion = undefined;
  try {
    if (admittedDamage(database)) reproveDamage(database);
    else if (reader === undefined) validateAuthorityStore(database, searchValidation);
    else admitChangesInterruptibly(database, reader, { search: searchValidation, observed, interrupt });
  } catch (error) {
    if (errorMode === "original" || isAdmissionInterruption(error)) throw error;
    throw new Error("run-search-index-rebuild-required", { cause: error });
  }
  const stable = observed === state.snapshotExternalDataVersion && readIntPragma(database, "data_version") === observed;
  if (stable && (reader === undefined ? searchValidation !== "none" : searchValidation === "all")) state.validatedExternalDataVersion = observed;
}

export function validateExternalQuerySources(
  connection: ReadSnapshotConnection, errorMode: ErrorMode = "search-rebuild", searchValidation: SearchValidation = "all",
  interrupt: () => void = () => undefined,
): void {
  const { transactions } = connection;
  if (transactions.mode === "authority" || transactions.mode === "projection") return;
  const owner = connection.historyOwner();
  if (owner === undefined) {
    validatePeerStore(connection, { errorMode, searchValidation, interrupt });
    return;
  }
  owner.withAuthorityReadSnapshot(() => {
    validateExternalQuerySources(owner, errorMode, searchValidation, interrupt);
    if (owner.authorityGeneration() !== connection.authorityGeneration()) throw new AuthoritySnapshotChangedError();
  });
}

export function prepareChangeLogCommit(
  connection: Pick<ReadSnapshotConnection, "database" | "state" | "transactions" | "changeReader" | "clock">,
  mode: WriteMode, searchValidation: SearchValidation, insideDataVersion: number,
): (() => void) | undefined {
  const reader = connection.changeReader();
  if (reader === undefined) return undefined;
  const { state, transactions } = connection;
  const database = connection.database();
  const nowMs = connection.clock().now().getTime();
  if (mode === "authority" && transactions.dirty && (state.lastChangePruneMs === undefined || nowMs - state.lastChangePruneMs >= CHANGE_LOG_PRUNE_INTERVAL_MS)) {
    database.prepare(`DELETE FROM ${CHANGE_LOG_TABLE} WHERE seq<=?`).run(changeLogHighWater(database) - CHANGE_LOG_RETAINED_ENTRIES);
    state.lastChangePruneMs = nowMs;
  }
  const restart = mode === "projection" && searchValidation === "none" ? reader.settled : undefined;
  const current = restart === undefined ? reader.failed === undefined && !reader.wholeStore && insideDataVersion === state.validatedExternalDataVersion
    : insideDataVersion === restart.dataVersion;
  const high = changeLogHighWater(database), singleton = readSingletonImage(database);
  return () => {
    if (restart !== undefined) Object.assign(reader, { cursor: restart.cursor, failed: undefined, wholeStore: false, settled: undefined });
    if (current) Object.assign(reader, { cursor: high, singleton });
    if (restart !== undefined && current) state.validatedExternalDataVersion = insideDataVersion;
  };
}

function projectionReads(): ProjectionRowReads {
  return { admissions: new Map(), runs: new Map(), commands: new Map(), audits: new Map(), settlements: new Map() };
}

export function observeSnapshotReads<T>(connection: ReadSnapshotConnection, record: (table: string) => void, read: () => T): T {
  const { state } = connection;
  if (connection.transactions.mode !== "read") throw new Error("authority-observation-snapshot-required");
  return observeTables(connection.database(), record, () => {
    const previous = state.projectionRowReads;
    state.projectionRowReads = projectionReads();
    try {
      connection.openDelegationSnapshot();
      connection.resetLifecycleLookups();
      return read();
    } finally {
      state.projectionRowReads = previous;
      connection.resetLifecycleLookups();
      connection.openDelegationSnapshot();
    }
  });
}

export function readProjectionRecord<Key, Value>(
  connection: Pick<ReadSnapshotConnection, "assertOpen">, memo: Map<Key, Value> | undefined, key: Key, read: () => Value,
): Value {
  if (memo === undefined) return read();
  connection.assertOpen();
  const cached = memo.get(key);
  if (cached !== undefined) return structuredClone(cached);
  const value = read();
  if (value !== undefined) memo.set(key, structuredClone(value));
  return value;
}

function readAndCommit<Result>(
  connection: ReadSnapshotConnection, database: DatabaseSync, read: () => Result, witnesses: OperationProof["witnesses"],
): Result {
  connection.assertOpen();
  if (connection.historyOwner() !== undefined) validateHistoryRead(database, readIntPragma(database, "data_version"));
  else if (admittedDamage(database)) validateExternalQuerySources(connection, "original", "all");
  const result = withNativeRecordReadScope(read);
  revalidateOperationProof(witnesses);
  connection.assertOpen();
  database.exec("COMMIT");
  return result;
}

function withOutermostReadSnapshot<Result>(connection: ReadSnapshotConnection, read: () => Result): Result {
  const { state, transactions } = connection;
  clearOperationProofSlots();
  connection.assertAdmissionLive();
  const slow = connection.beginSlowOperation("read-snapshot");
  let ownerLost = false;
  try {
    const witnesses = new Map(outermostOperationProof()?.witnesses);
    const database = connection.database();
    state.snapshotExternalDataVersion = readIntPragma(database, "data_version");
    database.exec("BEGIN");
    transactions.depth = 1;
    transactions.mode = "read";
    state.projectionRowReads = projectionReads();
    connection.openDelegationSnapshot();
    transactions.dirty = false;
    try {
      return readAndCommit(connection, database, read, witnesses);
    } catch (error) {
      ownerLost = connection.isOwnerLost(error);
      try { database.exec("ROLLBACK"); }
      catch (rollback) { connection.failNativeClosure([error, rollback]); }
      throw error;
    } finally {
      clearOperationProofSlots();
      transactions.depth = 0;
      transactions.mode = undefined;
      connection.closeDelegationSnapshot();
      connection.resetLifecycleLookups();
      state.projectionRowReads = undefined;
      state.snapshotExternalDataVersion = undefined;
      transactions.dirty = false;
      slow.settled();
    }
  } finally {
    if (!ownerLost) slow.finish();
  }
}

export function withOwnReadSnapshot<Result>(connection: ReadSnapshotConnection, read: () => Result): Result {
  return withOperationProof(() => {
    if (connection.transactions.depth > 0) {
      if (connection.transactions.mode === "read") connection.assertAdmissionLive();
      else connection.assertOpen();
      return read();
    }
    return withOutermostReadSnapshot(connection, read);
  });
}

export function withReadSnapshot<Result>(connection: ReadSnapshotConnection, read: () => Result): Result {
  const owner = connection.historyOwner();
  if (owner === undefined || connection.transactions.depth > 0 || owner.transactions.depth > 0) return withOwnReadSnapshot(connection, read);
  for (let attempt = 0; attempt < HISTORY_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const paired = withOwnReadSnapshot(owner, () => {
      const authorityGeneration = owner.authorityGeneration();
      return withOwnReadSnapshot(connection, () => connection.authorityGeneration() === authorityGeneration ? { value: read() } : undefined);
    });
    if (paired !== undefined) return paired.value;
  }
  throw new AuthoritySnapshotChangedError();
}
