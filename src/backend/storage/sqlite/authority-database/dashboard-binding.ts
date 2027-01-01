import type { ActivityPage } from "./activity-run-pages.js";
import { submitWitnessWrite } from "../witness-write-client.js";
import type { NotificationHealthSchema } from "../notification-publications.js";
import { calendarChangeIntervalClear } from "./change-position.js";
import { activityRunWorkflows, bindApplicationActivity, readActivityRuns, readActivityEvidence, readFailurePatternPage,
  type ActivityEvidenceSelection, type ActivityReadConnection } from "./activity-reads.js";
import { checkQueueDaySources, listItemAttemptHistorySources, listQueueItemAttempts, readQueueDayCounts, withDashboardQueueRead,
  type QueueDayObservation, type QueueDayReadConnection } from "./queue-day-reads.js";
import { inspectSchema, queryRunCalendar, queryRunSummaries, readRunSummaries, rebuildRunSearchIndex, registerRunSearchDeclarations, runSummaryReadPosition, summaryWorkflows, type RunSummaryReadConnection } from "./run-summary-reads.js";
import { validateExternalQuerySources, withReadSnapshot } from "./read-snapshots.js";
import { withTransaction } from "./transaction-scope.js";
import { readRunSettlementRow } from "../run-settlement-row.js";
import type { z } from "zod";
import { type RunRecord } from "../../../../models/run/record.js";
import { runIndex } from "../isolated-history-store.js";
import { createRunSearchIndex, readFailurePatternPage as readNativeFailurePatternPage } from "../run-search-index.js";
import { readDailyRecordsNavigation } from "../daily-records-navigation.js";
import { createRunSummaries } from "../run-summaries.js";
import { readAppSettings } from "../settings-storage.js";
import { retainedDelegationManifests } from "../delegation-authority.js";
import { changeLogHighWater, readSingletonImage } from "../authority-change-admission.js";
import { readIntPragma, readTextPragma, AuthoritySchemaInspectionSchema, tableNames } from "../authority-connection.js";
import type { SessionReader } from "./session.js";

export function bindActivityReadConnection(session: SessionReader<"activityState" | "assertOpen" | "database" | "delegationReads" | "getRunSummaries" | "historyLanes" | "nativeRows" | "readSnapshotConnection" | "repositories" | "withAuthorityReadSnapshot">): ActivityReadConnection {
  return {
    get state() { return session().activityState; },
    prepare: sql => session().database.prepare(sql),
    assertOpen: () => session().assertOpen(),
    readSnapshot: read => withReadSnapshot(session().readSnapshotConnection, read),
    authorityReadSnapshot: read => session().withAuthorityReadSnapshot(read),
    validateSources: () => validateExternalQuerySources(session().readSnapshotConnection),
    parseNativeRow: (table, row, schema) => session().nativeRows.parseNativeRow(table, row, schema),
    listPendingArtifacts: () => session().repositories().artifactOutbox.listPending(),
    readFailure: id => session().repositories().failures.get(id),
    readWriteAttempt: id => session().repositories().writeAttempts.get(id),
    readCommand: id => session().repositories().commands.get(id),
    readRunResult: id => session().repositories().runResults.get(id),
    readRun: id => session().repositories().runs.get(id),
    readParents: envelopes => session().repositories().dependencies.parents(envelopes),
    retainedManifests: runId => retainedDelegationManifests(session().repositories(), runId),
    waitState: run => session().delegationReads.waitState(run),
    workflows: () => session().getRunSummaries().workflows(),
    runIndex: index => runIndex(session().database, index),
    assertSearchReady: () => {
      if (readSingletonImage(session().database).search_state !== "ready") throw new Error("run-search-index-rebuild-required");
    },
    failurePage: (through, after) => readNativeFailurePatternPage(session().database, session().historyLanes.owner !== undefined, through, after),
    readSettlement: id => readRunSettlementRow(session().database, id),
  };
}

export function bindQueueReadConnection(session: SessionReader<"capturedChangeKey" | "changePosition" | "changePositionConnection" | "database" | "delegationReads" | "readQueueDayCounts" | "readSnapshotConnection" | "repositories" | "transactionState" | "withAuthorityReadSnapshot">): QueueDayReadConnection {
  return {
    state: {},
    prepare: sql => session().database.prepare(sql),
    mode: () => session().transactionState.mode,
    readSnapshot: read => withReadSnapshot(session().readSnapshotConnection, read),
    authorityReadSnapshot: read => session().withAuthorityReadSnapshot(read),
    validateExternalSources: () => validateExternalQuerySources(session().readSnapshotConnection),
    highWater: () => changeLogHighWater(session().database),
    readSettings: () => readAppSettings(session().database),
    calendarIntervalClear: (from, through) => calendarChangeIntervalClear(session().changePositionConnection.readChanges, from, through),
    readCounts: (from, to) => session().readQueueDayCounts(from, to),
    runDayIndex: () => runIndex(session().database, "runs_day_idx"),
    readParents: envelopes => session().repositories().dependencies.parents(envelopes),
    snapshotMemo: () => session().delegationReads.snapshotMemo(),
    changeReaderAvailable: () => session().changePosition.reader !== undefined,
    capturedPosition: () => session().capturedChangeKey(),
  };
}

export function bindRunSummaryConnection(session: SessionReader<"assertOpen" | "capturedChangeKey" | "changePosition" | "changePositionConnection" | "database" | "delegationReads" | "getMeta" | "now" | "readSnapshotConnection" | "repositories" | "transactionConnection" | "transactionState" | "withAuthorityReadSnapshot">): RunSummaryReadConnection {
  return {
    state: {},
    createSummaries: () => createRunSummaries(session().database, run => session().delegationReads.waitState(run), envelopes => session().repositories().dependencies.parents(envelopes)),
    authorityReadSnapshot: read => session().withAuthorityReadSnapshot(read),
    validateSources: () => validateExternalQuerySources(session().readSnapshotConnection),
    getMeta: () => session().getMeta(),
    mode: () => session().transactionState.mode,
    searchState: () => readSingletonImage(session().database).search_state,
    capturedPosition: () => session().capturedChangeKey(),
    changeReaderAvailable: () => session().changePosition.reader !== undefined,
    calendarIntervalClear: (from, through) => calendarChangeIntervalClear(session().changePositionConnection.readChanges, from, through),
    project: (run, searchValidation) => withTransaction(session().transactionConnection, "projection", run, searchValidation),
    runSearch: () => createRunSearchIndex(session().database),
    now: () => session().now(),
    assertOpen: () => session().assertOpen(),
    tableNames: () => tableNames(session().database),
    readIntPragma: name => readIntPragma(session().database, name),
    readTextPragma: name => readTextPragma(session().database, name),
  };
}

type HealthRecords = readonly z.input<typeof NotificationHealthSchema>[];

export function bindDashboard(session: SessionReader<"admission" | "assertOpen" | "database" | "openMode" | "changeKey" | "activityReadConnection" | "queueReadConnection" | "runSummaryConnection">) {
  return {
    async writeNotificationHealth(records: HealthRecords | Promise<HealthRecords>, signal?: AbortSignal, onUnusedClosed?: () => void, onReady?: () => void) {
      const owner = session();
      owner.assertOpen();
      if (owner.openMode !== "read-write" || owner.database.isTransaction || Array.isArray(records) && records.length === 0) throw new Error("health-write-scope-invalid");
      const generation = await submitWitnessWrite(owner.admission, records, undefined, { signal, onUnusedClosed, onReady });
      return { generation, key: owner.changeKey() };
    },
    checkQueueDaySources: (day: string, previous?: number | QueueDayObservation) => checkQueueDaySources(session().queueReadConnection, day, previous),
    readApplicationActivity: bindApplicationActivity(session().activityReadConnection),
    inspectSchema: (): z.infer<typeof AuthoritySchemaInspectionSchema> => inspectSchema(session().runSummaryConnection),
    listQueueItemAttempts: (day: string, input: unknown): readonly RunRecord[] => listQueueItemAttempts(session().queueReadConnection, day, input),
    readQueueDayCounts: (fromDay: string, toDay: string) => readQueueDayCounts(session().queueReadConnection, fromDay, toDay),
    listItemAttemptHistorySources: (input: unknown) => listItemAttemptHistorySources(session().queueReadConnection, input),
    summaryWorkflows: () => summaryWorkflows(session().runSummaryConnection),
    queryRunSummaries: (query: Parameters<ReturnType<typeof createRunSummaries>["query"]>[1]) => queryRunSummaries(session().runSummaryConnection, query),
    readFailurePatternPage: (through: string, after?: Parameters<typeof readNativeFailurePatternPage>[3]) => readFailurePatternPage(session().activityReadConnection, through, after),
    readDailyRecordsNavigation: (query: Parameters<typeof readDailyRecordsNavigation>[1]) => readDailyRecordsNavigation(session().activityReadConnection, query),
    activityRunWorkflows: () => activityRunWorkflows(session().activityReadConnection),
    readActivityRuns: (from: string, to: string, page?: ActivityPage) => readActivityRuns(session().activityReadConnection, from, to, page),
    readActivityEvidence: (input: ActivityEvidenceSelection, paged = false) => readActivityEvidence(session().activityReadConnection, input, paged),
    runSummaryReadPosition: () => runSummaryReadPosition(session().runSummaryConnection),
    queryRunCalendar: (query: Parameters<ReturnType<typeof createRunSummaries>["calendar"]>[1]) => queryRunCalendar(session().runSummaryConnection, query),
    withDashboardQueueRead: <Result>(read: () => Result): Result => withDashboardQueueRead(session().queueReadConnection, read),
    readRunSummaries: () => readRunSummaries(session().runSummaryConnection),
    registerRunSearchDeclarations: (input: unknown): void => { registerRunSearchDeclarations(session().runSummaryConnection, input); },
    rebuildRunSearchIndex: (input: unknown) => rebuildRunSearchIndex(session().runSummaryConnection, input),
  } as const;
}
