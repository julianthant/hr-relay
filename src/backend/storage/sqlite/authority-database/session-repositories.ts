import { rawChangeKey, runRowsChangeIntervalClear } from "./change-position.js";
import { assertCurrentExecution } from "./terminal-evidence-checks.js";
import { readProjectionRecord, validateExternalQuerySources, withReadSnapshot } from "./read-snapshots.js";
import { authorityWrite, publishLogAfterCommit } from "./transaction-scope.js";
import { bindAuthorityConnection, buildAuthorityRepositories } from "./repository-binding.js";
import type { AuthorityClaimOperations, AuthorityConnection, AuthorityWriteReads } from "../authority-repositories/connection.js";
import { createLifecycleCommandLookups, hasCompetingWriteTransition, revisionRows, runRevisions, saveDecisionRows } from "../authority-repositories/lifecycle-command-lookups.js";
import { bindDelegationOperations } from "../authority-repositories/delegation-operations.js";
import { createRunRows } from "../authority-repositories/run-rows.js";
import { createWriteIntentRows } from "../authority-repositories/write-intent-rows.js";
import { createDelegationReadMemo } from "../authority-repositories/delegation-read-memo.js";
import { updateRunRecord } from "../run-record-row.js";
import { authenticateDelegationRefresh } from "../delegation-refresh.js";
import { holdsWriteAnswer } from "../write-answer-authority.js";
import { authenticateDescendantHome } from "../delegation-authority.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { SessionReader } from "./session.js";

type SessionDatabase = ReturnType<SessionReader<"database">>["database"];
type ReusedStatement = ReturnType<SessionDatabase["prepare"]>;
const reusedStatements = new WeakMap<object, Map<string, ReusedStatement>>();
function reusedStatement(database: SessionDatabase, sql: string) {
  const cache = reusedStatements.get(database) ?? new Map<string, ReusedStatement>();
  reusedStatements.set(database, cache);
  const cached = cache.get(sql) ?? database.prepare(sql);
  cache.set(sql, cached);
  return cached;
}

export type RowPorts = Readonly<{
  rowAccess: Pick<AuthorityConnection, "authorityWrite" | "parseNativeRow" | "prepare" | "reused" | "readRecord" | "transactionMode" | "withAuthorityTransaction">;
  delegation: ReturnType<typeof bindDelegationOperations>;
  delegationReads: ReturnType<typeof createDelegationReadMemo>;
  runRows: ReturnType<typeof createRunRows>;
  claims: AuthorityClaimOperations;
  writeReads: AuthorityWriteReads;
  writeRows: ReturnType<typeof createWriteIntentRows>;
}>;

export function bindRowPorts(session: SessionReader<"changePosition" | "changePositionConnection" | "database" | "executionProofConnection" | "lifecycleHooks" | "nativeRows" | "readSnapshotConnection" | "readSnapshotState" | "repositories" | "transactionConnection" | "transactionState" | "withAuthorityTransaction">): RowPorts {
  const rowAccess: Pick<AuthorityConnection, "authorityWrite" | "parseNativeRow" | "prepare" | "reused" | "readRecord" | "transactionMode" | "withAuthorityTransaction"> = {
    prepare: sql => session().database.prepare(sql),
    reused: { prepare: sql => reusedStatement(session().database, sql) },
    readRecord: (table, key, schema) => session().nativeRows.readRecord(table, key, schema),
    parseNativeRow: (table, row, schema) => session().nativeRows.parseNativeRow(table, row, schema),
    authorityWrite: (table, operation) => authorityWrite(session().transactionConnection, table, operation),
    withAuthorityTransaction: work => session().withAuthorityTransaction(work),
    transactionMode: () => session().transactionState.depth === 0 ? undefined : session().transactionState.mode,
  };
  const delegation = bindDelegationOperations(() => session().repositories());
  const delegationReads = createDelegationReadMemo({ ...rowAccess, delegation, savepointRollbacks: () => session().transactionState.savepointRollbacks });
  const runRows = createRunRows({ ...rowAccess,
    readProjected: (runId, read) => readProjectionRecord(session().readSnapshotConnection, session().readSnapshotState.projectionRowReads?.runs, runId, read),
    updateRecord: record => updateRunRecord(session().database, record), afterWrite: record => { session().lifecycleHooks?.afterRunWrite?.(record); } });
  const claims: AuthorityClaimOperations = {
    runAdmission: () => session().repositories().runs.admission(),
    matchesClaim: input => session().repositories().runtimeConfig.matchesClaim(input),
    matchesRun: (configFingerprint, runFingerprint) => session().repositories().runtimeConfig.matchesRun(configFingerprint, runFingerprint),
    authenticateDelegationRefresh: (...rest) => authenticateDelegationRefresh(session().repositories(), ...rest),
    reconcileDependencies: (runId, now) => session().repositories().dependencies.reconcile(runId, now),
    dependencyReadiness: (runId, intent) => session().repositories().dependencies.readiness(runId, intent),
    afterClaimSelection: () => { session().lifecycleHooks?.afterClaimSelection?.(); },
    withTemporaryChanges: work => {
      const before = rawChangeKey(session().changePositionConnection).totalChanges;
      try { return work(); } finally { session().readSnapshotState.temporaryProjectionChanges += rawChangeKey(session().changePositionConnection).totalChanges - before; }
    },
    changeReaderSchemaCookie: () => session().changePosition.reader?.schemaCookie,
  };
  const writeReads: AuthorityWriteReads = {
    readRun: runId => runRows.read(runId), workerSlot: workerId => session().repositories().workerSlots.get(workerId),
    holdsWriteAnswer: run => holdsWriteAnswer(session().repositories(), run),
    authenticDescendantHome: (run, homeWorkflow) => authenticateDescendantHome(session().repositories(), run, homeWorkflow),
    assertCurrentExecution: (runId, claim) => { assertCurrentExecution(session().executionProofConnection, runId, claim); },
    getCommand: commandId => session().repositories().commands.get(commandId), getCommandAudit: auditId => session().repositories().commandAudits.get(auditId),
  };
  const writeRows = createWriteIntentRows({ ...rowAccess, writeReads, markAuthorityDirty: () => { session().transactionState.dirty = true; } });
  return { rowAccess, delegation, delegationReads, runRows, claims, writeReads, writeRows };
}

export function bindLifecycleLookups(session: SessionReader<"activityState" | "changePosition" | "database" | "historyLanes" | "readSnapshotState" | "transactionState">): ReturnType<typeof createLifecycleCommandLookups> {
  return createLifecycleCommandLookups({ prepare: sql => session().database.prepare(sql),
    projectionOrder: () => session().activityState.runPage || session().transactionState.mode !== "read" || session().changePosition.reader === undefined || session().readSnapshotState.snapshotExternalDataVersion === undefined
      || session().readSnapshotState.validatedExternalDataVersion !== session().readSnapshotState.snapshotExternalDataVersion ? undefined : session().historyLanes.owner === undefined ? "commands" : "history" });
}

function bindSaveDecisionReads(session: SessionReader<"historyLanes" | "rowAccess" | "delegationReads">):
  Pick<AuthorityConnection, "saveDecisionScope" | "saveDecisionRows" | "hasCompetingWriteTransition"> {
  const order = () => session().historyLanes.owner === undefined ? "commands" as const : "history" as const;
  return {
    saveDecisionScope: () => session().delegationReads.saveDecisionScope(),
    saveDecisionRows: (select, runId, attemptId) => saveDecisionRows(session().rowAccess, order(), select, { runId, attemptId }),
    hasCompetingWriteTransition: (runId, commandId, version) => hasCompetingWriteTransition(session().rowAccess, order(), runId, { commandId, version }),
  };
}

export function finishRepositoryConnection(session: SessionReader<"admission" | "afterAuthorityCommit" | "assertOpen" | "changePosition" | "changePositionConnection" | "claims" | "clock" | "credentialCommandIds" | "database" | "delegation" | "delegationReads" | "getMeta" | "getRunSummaries" | "historyLanes" | "lifecycleHooks" | "lifecycleLookups" | "nativeRows" | "readSnapshotConnection" | "readSnapshotState" | "repositories" | "rowAccess" | "runRows" | "transactionState" | "writeReads" | "writeRows">): AuthorityConnection {
  return bindAuthorityConnection(session().database, {
      ...session().rowAccess,
      admission: session().admission,
      now: () => session().clock.now(),
      insertSimpleRecord: (table, input) => session().nativeRows.insertSimpleRecord(table, input),
      withReadSnapshot: (read) => withReadSnapshot(session().readSnapshotConnection, read),
      validateExternalQuerySources: () => { validateExternalQuerySources(session().readSnapshotConnection); },
      readProjectedSettlement: (key, read) => readProjectionRecord(session().readSnapshotConnection, session().readSnapshotState.projectionRowReads?.settlements, key, read),
      readProjectedCommand: (key, read) => readProjectionRecord(session().readSnapshotConnection, session().readSnapshotState.projectionRowReads?.commands, key, read),
      readProjectedAudit: (key, read) => readProjectionRecord(session().readSnapshotConnection, session().readSnapshotState.projectionRowReads?.audits, key, read),
      ...bindSaveDecisionReads(session),
      revisionRows,
      runRevisions,
      projectedLifecycleRows: (key, index) => session().lifecycleLookups.rows(key, index),
      readDelegationInvocations: (key, read) => session().delegationReads.invocations(key, read),
      readDelegationGroup: (manifest) => session().delegationReads.group(manifest),
      readDelegationWaitState: (run, view) => session().delegationReads.waitState(run, view),
      delegationSnapshotMemo: () => session().delegationReads.snapshotMemo(),
      delegation: session().delegation,
      writeReads: session().writeReads, writeRows: session().writeRows, runRows: session().runRows, claims: session().claims,
      runQueries: {
        authorityGeneration: () => session().getMeta().authorityGeneration,
        historyOwned: () => session().historyLanes.owner !== undefined,
        runSummaryWorkflows: () => session().getRunSummaries().workflows(),
        assertOpen: () => { session().assertOpen(); },
        rawChangeKey: () => rawChangeKey(session().changePositionConnection),
        countTemporaryChanges: changes => { session().readSnapshotState.temporaryProjectionChanges += changes; },
        changeLogHighWater: () => session().changePositionConnection.highWater(),
        runRowsUnchanged: (cursor, through) => runRowsChangeIntervalClear(session().changePositionConnection, cursor, through),
        afterDeleteStep: (runId, step) => session().lifecycleHooks?.afterDeleteStep?.({ runId, step }),
        purgeRunLogs: runId => { publishLogAfterCommit(session().transactionState, { kind: "purge-runs", runIds: [runId] }); },
      },
      exec: (sql) => { session().database.exec(sql); },
      runtimeConfigGeneration: () => session().repositories().runtimeConfig.get()?.generation,
      readProjectedAdmission: (generation, read) => readProjectionRecord(session().readSnapshotConnection, session().readSnapshotState.projectionRowReads?.admissions, generation, read),
      admissionHoldsIndexed: () => session().transactionState.mode === "read" && session().changePosition.reader !== undefined && session().readSnapshotState.snapshotExternalDataVersion !== undefined
        && session().readSnapshotState.validatedExternalDataVersion === session().readSnapshotState.snapshotExternalDataVersion,
      updateRunRow: (run) => { session().runRows.write(run, "update"); },
      readCommandRow: (commandId) => session().nativeRows.readCommandRow(commandId),
      savepointRollbacks: () => session().transactionState.savepointRollbacks,
      ownsCredentialCommandId: (commandId) => session().credentialCommandIds(commandId),
      afterAuthorityCommit: (publish) => session().afterAuthorityCommit(publish),
      repositories: () => session().repositories(),
      appendTimelineEvent: (event) => session().repositories().timelineEvents.append(event),
    });
}

export function finishAuthorityRepositories(session: SessionReader<"assistantEpoch" | "changeKey" | "database" | "historyLanes" | "transactionState">, connection: AuthorityConnection): AuthorityRepositories {
  return buildAuthorityRepositories(connection, {
      database: session().database, state: session().transactionState,
      epoch: () => session().assistantEpoch(), cursorOffset: () => session().historyLanes.cursorOffset,
      changeKey: () => session().changeKey(),
    });
}
