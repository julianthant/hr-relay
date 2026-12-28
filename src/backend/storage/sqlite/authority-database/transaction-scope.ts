import type { DatabaseSync } from "node:sqlite";
import type { AuthorityTableName } from "../../../../models/config/authority.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { clearOperationProofSlots, outermostOperationProof, revalidateOperationProof, withOperationProof, type OperationProof } from "../../configuration/credential-safe-file.js";
import type { LogMutation } from "../../events/log-mutations.js";
import { beginStoreWitness, commitWithStoreWitness } from "../../admission/stopped-store-witness.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { hasUnprovedSourceClosure } from "../../source-closure.js";
import { changeLogHighWater, readAuthorityChanges } from "../authority-change-admission.js";
import { readIntPragma, sqliteChanges } from "../authority-connection.js";
import { AuthorityWriterBusyError } from "../authority-errors.js";
import type { SlowOperationHook } from "../authority-repositories.js";
import { releaseFenceRows } from "../restore-fence-digest.js";
import { withNativeRecordReadScope } from "../run-record-row.js";
import { createRunSearchIndex } from "../run-search-index.js";

export type WriteMode = "authority" | "projection";
export type SearchValidation = "all" | "progress" | "none";
type ErrorMode = "search-rebuild" | "original";

export type TransactionState = {
  depth: number;
  mode: WriteMode | "read" | undefined;
  savepointSequence: number;
  savepointRollbacks: number;
  retainedSavepointFailure?: unknown;
  dirty: boolean;
  commitCallbacks: (() => void)[];
  logPublisher: ((mutation: LogMutation) => void) | undefined;
  debugAppendsOwnedByLogWriter: boolean;
  slowDepth: number;
};

export type TransactionConnection = Readonly<{
  database(): DatabaseSync;
  state: TransactionState;
  readState: { snapshotExternalDataVersion: number | undefined; validatedExternalDataVersion: number | undefined };
  historyOwned(): boolean;
  assertOpen(): void;
  admitMutation(): void;
  store(): { admission: RuntimeAdmission; path: string };
  failNativeClosure(errors: unknown[]): never;
  isOwnerLost(error: unknown): boolean;
  readSnapshot<Result>(read: () => Result): Result;
  validateSources(errorMode: ErrorMode, searchValidation: SearchValidation): void;
  now(): string;
  clock(): Clock;
  slowOperation(): SlowOperationHook | undefined;
  authorityGeneration(): number;
  guardLogoutPreimage(): void;
  publishLogoutPostimage(): void;
  prepareChangeLogCommit(mode: WriteMode, searchValidation: SearchValidation, insideDataVersion: number): (() => void) | undefined;
  hasChangeReader(): boolean;
  closeTransactionReads(): void;
}>;

type SlowOperation = { settled(): void; finish(phase?: "failed"): void };

export function beginSlowOperation(connection: Pick<TransactionConnection, "state" | "clock" | "slowOperation">, name: string): SlowOperation {
  const { state } = connection;
  if (connection.slowOperation() === undefined || state.slowDepth > 0) return { settled() {}, finish() {} };
  const startedMs = connection.clock().monotonicMs();
  state.slowDepth += 1;
  let settled = false;
  let finished = false;
  let durationMs = 0;
  const settle = () => {
    if (settled) return;
    settled = true;
    durationMs = connection.clock().monotonicMs() - startedMs;
    state.slowDepth -= 1;
  };
  return {
    settled: settle,
    finish: phase => {
      if (finished) return;
      finished = true;
      if (!settled) {
        durationMs = connection.clock().monotonicMs() - startedMs;
        state.slowDepth -= 1;
        settled = true;
      }
      if (durationMs <= 50) return;
      state.slowDepth += 1;
      try {
        connection.slowOperation()?.({ name, durationMs, ...(phase === undefined ? {} : { phase }) });
      } catch { return; } finally {
        state.slowDepth -= 1;
      }
    },
  };
}

function withSavepoint<Result>(connection: Pick<TransactionConnection, "database" | "state" | "failNativeClosure">, mode: WriteMode, work: () => Result): Result {
  const { state } = connection;
  if (state.mode === "read") throw new Error(`${mode} mutation cannot run inside an authority read snapshot`);
  if (state.mode === "projection" && mode === "authority") throw new Error("authority mutation cannot run inside a projection transaction");
  const database = connection.database();
  const savepoint = `authority_nested_${String(state.savepointSequence += 1)}`;
  const dirtyBefore = state.dirty;
  const callbacksBefore = state.commitCallbacks.length;
  database.exec(`SAVEPOINT ${savepoint}`);
  state.depth += 1;
  try {
    const result = work();
    database.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      database.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (rollback) {
      try { connection.failNativeClosure([error, rollback]); }
      catch (failure) {
        state.retainedSavepointFailure = failure;
        throw failure;
      }
    }
    state.savepointRollbacks += 1;
    state.dirty = dirtyBefore;
    state.commitCallbacks.splice(callbacksBefore);
    throw error;
  } finally { state.depth -= 1; }
}

function beginWrite(database: DatabaseSync): void {
  try { database.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    if (error instanceof Error && "errcode" in error && error.errcode === 5) throw new AuthorityWriterBusyError({ cause: error });
    throw error;
  }
}

type WriteAttempt<Result> = {
  mode: WriteMode;
  work: () => Result;
  searchValidation: SearchValidation;
  witnesses: OperationProof["witnesses"];
};

function contiguousHighWater(database: DatabaseSync, cursor: number): number | undefined {
  const pageSize = 256;
  const high = changeLogHighWater(database);
  if (high <= cursor) return undefined;
  while (cursor < high) {
    const page = readAuthorityChanges(database, cursor, pageSize);
    if (page.length !== Math.min(pageSize, high - cursor) || page.some((row, index) => row.seq !== cursor + index + 1)) return undefined;
    cursor += page.length;
  }
  return high;
}

function commitWrite<Result>(connection: TransactionConnection, input: WriteAttempt<Result>): Result {
  const { mode, work, searchValidation, witnesses } = input;
  const { state, readState } = connection;
  const database = connection.database();
  const search = createRunSearchIndex(database);
  const priorSearch = search.publication();
  const insideDataVersion = readIntPragma(database, "data_version");
  const cursor = mode === "authority" ? changeLogHighWater(database) : 0;
  const capture = mode === "authority" ? beginStoreWitness({ ...connection.store(), database }, cursor, insideDataVersion) : undefined;
  connection.guardLogoutPreimage();
  const result = withNativeRecordReadScope(work);
  if (state.dirty) {
    const update = database.prepare("UPDATE database_states SET authority_generation=authority_generation+1,updated_at=?,search_state='invalid',search_generation=NULL WHERE id=1").run(connection.now());
    if (sqliteChanges(update.changes) !== 1) throw new Error("authority generation singleton is missing");
    search.publishChanges(connection.authorityGeneration(), connection.now(), priorSearch);
  }
  revalidateOperationProof(witnesses);
  connection.admitMutation();
  connection.assertOpen();
  connection.publishLogoutPostimage();
  const settleChangeLog = connection.prepareChangeLogCommit(mode, searchValidation, insideDataVersion);
  if (state.dirty) {
    const high = contiguousHighWater(database, cursor);
    commitWithStoreWitness({ ...connection.store(), database, capture, high }, () => database.exec("COMMIT"));
  } else database.exec("COMMIT");
  if (searchValidation === "none" && !connection.hasChangeReader()) readState.validatedExternalDataVersion = readState.snapshotExternalDataVersion;
  settleChangeLog?.();
  return result;
}

function finishWrite<Result>(connection: TransactionConnection, slow: SlowOperation, input: WriteAttempt<Result>): Result {
  const { state, readState } = connection;
  const database = connection.database();
  let result: Result;
  const failures: unknown[] = [];
  try {
    result = commitWrite(connection, input);
  } catch (error) {
    failures.push(error);
    try { if (database.isTransaction) database.exec("ROLLBACK"); }
    catch (rollback) { failures.push(rollback); }
    state.commitCallbacks.splice(0);
    throw error;
  } finally {
    const closureFailed = failures.length > 1 || (failures.length === 1
      && failures[0] !== state.retainedSavepointFailure && hasUnprovedSourceClosure(failures[0]));
    const failureCount = failures.length;
    state.retainedSavepointFailure = undefined;
    if (input.mode === "authority") {
      try { releaseFenceRows(database); }
      catch (cleanup) {
        failures.push(cleanup);
      }
    }
    clearOperationProofSlots();
    state.depth = 0;
    state.mode = undefined;
    connection.closeTransactionReads();
    readState.snapshotExternalDataVersion = undefined;
    state.dirty = false;
    slow.settled();
    if (closureFailed || failures.length > failureCount) connection.failNativeClosure(failures);
  }
  for (const callback of state.commitCallbacks.splice(0)) {
    try { callback(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "authority-commit-publication-failed", { cause: failures[0] });
  return result;
}

function withOutermostWrite<Result>(connection: TransactionConnection, mode: WriteMode, work: () => Result, searchValidation: SearchValidation): Result {
  const { state, readState } = connection;
  const slow = beginSlowOperation(connection, mode === "authority" ? "authority-transaction" : "projection-transaction");
  let ownerLost = false, phase: "failed" | undefined;
  try {
    connection.admitMutation();
    const witnesses = new Map(outermostOperationProof()?.witnesses);
    if (mode === "projection") connection.readSnapshot(() => { connection.validateSources("original", searchValidation); });
    const database = connection.database();
    readState.snapshotExternalDataVersion = readIntPragma(database, "data_version");
    beginWrite(database);
    state.depth = 1;
    state.mode = mode;
    state.dirty = false;
    return finishWrite(connection, slow, { mode, work, searchValidation, witnesses });
  } catch (error) {
    ownerLost = connection.isOwnerLost(error);
    if (mode === "authority") phase = "failed";
    throw error;
  } finally {
    if (ownerLost) slow.settled(); else slow.finish(phase);
  }
}

export function withTransaction<Result>(connection: TransactionConnection, mode: WriteMode, work: () => Result, searchValidation: SearchValidation = "all"): Result {
  if (connection.historyOwned()) throw new Error("isolated-history-read-only");
  return withOperationProof(() => {
    if (connection.state.depth === 0) clearOperationProofSlots();
    connection.assertOpen();
    if (connection.state.depth > 0) return withSavepoint(connection, mode, work);
    return withOutermostWrite(connection, mode, work, searchValidation);
  });
}

export function authorityWrite<Outcome extends Readonly<{ result: unknown; changes: number }>>(
  connection: TransactionConnection, table: AuthorityTableName, operation: () => Outcome,
): Outcome["result"] {
  if (table === "database_states") throw new Error("database_states is mutated only by the generation and migration protocols");
  return withTransaction(connection, "authority", () => {
    const outcome = operation();
    if (outcome.changes > 0) connection.state.dirty = true;
    return outcome.result;
  });
}

export function afterAuthorityCommit(state: TransactionState, publish: () => void): void {
  if (state.depth === 0) {
    publish();
    return;
  }
  if (state.mode !== "authority") throw new Error("authority publication requires an authority transaction");
  state.commitCallbacks.push(publish);
}

export function bindLogPublisher(
  connection: Pick<TransactionConnection, "state" | "assertOpen">, publish: (mutation: LogMutation) => void, debugAppends?: "writer-thread",
): () => void {
  connection.assertOpen();
  const { state } = connection;
  if (state.logPublisher !== undefined) throw new Error("log-publisher-already-bound");
  state.logPublisher = publish;
  state.debugAppendsOwnedByLogWriter = debugAppends === "writer-thread";
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.logPublisher = undefined;
    state.debugAppendsOwnedByLogWriter = false;
  };
}

export function publishLogAfterCommit(state: TransactionState, mutation: LogMutation, required = false): void {
  const publish = state.logPublisher;
  if (publish === undefined) { if (required) throw new Error("log-publisher-unavailable"); return; }
  if (state.depth > 0 && state.mode === "authority") state.commitCallbacks.push(() => { publish(mutation); }); else publish(mutation);
}
