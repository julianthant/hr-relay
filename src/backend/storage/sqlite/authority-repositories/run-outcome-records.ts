import { z } from "zod";
import { ConfigSnapshotRecordSchema, ConfigSnapshotWriteSchema } from "../../../../models/config/snapshot.js";
import { DeletedRunRecordSchema } from "../../../../models/run/deleted-run.js";
import { RunRecordSchema, runClaim } from "../../../../models/run/record.js";
import { RunResultRecordSchema } from "../../../../models/run/result.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { DryRunScenarioResultSchema } from "../../../../models/trust/dry-run-scenario-result.js";
import { FailureRecordSchema, type FailureRecord } from "../../../../models/trust/failure.js";
import { GateResultRecordSchema } from "../../../../models/workflow/gates.js";
import { FailureFingerprintSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { CountRowSchema, sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { CURRENT_READERS } from "../authority-run-evidence.js";
import { deletedRunFromRow } from "../deleted-run-row.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { runRecordFromRow } from "../run-record-row.js";
import { runSettlementContext } from "../run-settlement-row.js";
import type { RunAdmissionFact, RunStepFact } from "../run-state-facts.js";
import { RunItemQuerySchema } from "../run-store-contracts.js";
import { timelineEventFromRow } from "../timeline-repository.js";
import type { AuthorityConnection, AuthorityNativeOperations } from "./connection.js";

type OutcomeConnection = Pick<AuthorityConnection, "authorityWrite" | "insertSimpleRecord" | "parseNativeRow" | "prepare" | "reused"
  | "readProjectedSettlement" | "readRecord" | "validateExternalQuerySources" | "withReadSnapshot"> & Readonly<{
  nativeOperations: Pick<AuthorityNativeOperations, "appendRunStateFact" | "assertTerminalEvidenceOwner" | "authenticatedPublicationDeletion"
    | "changeLogHighWater" | "countActivityConfirmations" | "readAuthorityChanges" | "readConfirmationPublication" | "readRunSettlementRow"
    | "readTimelineRun" | "runStateFacts" | "selectTransactions">;
}>;
type RunOutcomeRepositories = Pick<AuthorityRepositories, "configSnapshots" | "confirmedTransactionSources" | "deletedRuns"
  | "dryRunScenarioResults" | "failures" | "gateResults" | "runResults" | "runStateFacts">;
type RunFactClaim = Parameters<AuthorityRepositories["runStateFacts"]["step"]>[1];
type TransactionSelection = Parameters<AuthorityRepositories["confirmedTransactionSources"]["select"]>[0];

const RUN_CHANGE_TABLES = ["runs", "run_state_facts", "run_checkpoints", "gate_results", "run_failures", "run_receipts", "deleted_runs",
  "ocr_review_revisions", "ocr_approved_snapshots"];

function appendRunFact(connection: OutcomeConnection, runId: string, fact: RunAdmissionFact | RunStepFact, claim?: RunFactClaim): void {
  connection.authorityWrite("run_state_facts", () => {
    const raw = connection.prepare("SELECT * FROM main.runs WHERE id=?").get(runId);
    if (raw === undefined) throw new Error("run-state-fact-owner-missing");
    const run = runRecordFromRow(raw);
    const owner = fact.kind === "admitted" ? undefined : runClaim(run);
    if (fact.kind === "admitted" ? run.version !== 1 || run.lifecycle.state !== "queued"
      : fact.attempt !== run.envelope.attempt || claim === undefined) {
      throw new Error("run-state-fact-owner-mismatch");
    }
    if (fact.kind !== "admitted" && (owner === undefined
      || claim?.workerId !== owner.workerId || claim.claimGeneration !== owner.claimGeneration)) {
      throw new WorkerControlRefusal("worker-execution-lost");
    }
    return { result: undefined, changes: connection.nativeOperations.appendRunStateFact(runId, fact) };
  });
}

type HasFailedStart = (ids: readonly string[]) => boolean;
function runChanges(connection: OutcomeConnection, after: number | undefined, hasFailedStart: HasFailedStart) {
  return connection.withReadSnapshot(() => {
    const position = connection.nativeOperations.changeLogHighWater();
    if (after === undefined || after > position || position - after > 512) return { position, runIds: null, evidenceRunIds: [] };
    if (after === position) return { position, runIds: [], evidenceRunIds: [] };
    const changes = connection.nativeOperations.readAuthorityChanges(after, position - after);
    if (changes.length !== position - after) return { position, runIds: null, evidenceRunIds: [] };
    const runIds = new Set<string>(), evidenceRunIds = new Set<string>();
    for (const change of changes) {
      if (!RUN_CHANGE_TABLES.includes(change.table)) continue;
      for (const key of change.keys) {
        if (!key.startsWith("run:")) continue;
        runIds.add(key.slice(4));
        if (change.table !== "runs") evidenceRunIds.add(key.slice(4));
      }
    }
    const audits = changes.filter(change => change.table === "command_audits" && change.op === "insert");
    const ids = audits.flatMap(change => change.keys.filter(key => key.startsWith("command:")).map(key => key.slice(8)));
    const failedStart = ids.length > 0 && hasFailedStart(ids);
    return { position, runIds: [...runIds], evidenceRunIds: [...evidenceRunIds], ...(failedStart ? { failedStart } : {}) };
  });
}

function createRunStateFactRepository(connection: OutcomeConnection, hasFailedStart: HasFailedStart): AuthorityRepositories["runStateFacts"] {
  const { runStateFacts } = connection.nativeOperations;
  return {
    list: runId => connection.withReadSnapshot(() => runStateFacts.list(runId)),
    admission: runId => connection.withReadSnapshot(() => runStateFacts.admission(runId)),
    lastClaim: workerId => connection.withReadSnapshot(() => runStateFacts.lastClaim(workerId)),
    changes: after => runChanges(connection, after, hasFailedStart),
    admit: (runId, fact) => { appendRunFact(connection, runId, fact); },
    step: (runId, claim, fact) => { appendRunFact(connection, runId, fact, claim); },
  };
}

function listFailures(connection: OutcomeConnection, sql: string, parameter: string): readonly FailureRecord[] {
  const rows = connection.prepare(sql).all(parameter);
  return Object.freeze(rows.map((row) => connection.parseNativeRow("run_failures",row,FailureRecordSchema)));
}

function listFailuresByRuns(connection: OutcomeConnection, runIds: readonly string[]): ReadonlyMap<string, readonly FailureRecord[]> {
  const grouped = new Map<string, FailureRecord[]>();
  if (runIds.length === 0) return grouped;
  const rows = connection.reused.prepare("SELECT * FROM run_failures WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id")
    .all(JSON.stringify(runIds.map(runId => RunIdSchema.parse(runId))));
  for (const row of rows) {
    const failure = connection.parseNativeRow("run_failures", row, FailureRecordSchema);
    grouped.set(failure.runId, [...grouped.get(failure.runId) ?? [], failure]);
  }
  return grouped;
}

function createFailureRepository(connection: OutcomeConnection): AuthorityRepositories["failures"] {
  return Object.freeze({
    get: (failureId: string) => connection.readRecord("run_failures", failureId, FailureRecordSchema),
    listByRun: (runId: string) => listFailures(connection,
      "SELECT * FROM run_failures WHERE run_id = ? ORDER BY created_at, id",
      RunIdSchema.parse(runId),
    ),
    listByRuns: (runIds: readonly string[]) => listFailuresByRuns(connection, runIds),
    listByFingerprint: (fingerprint: string) => listFailures(connection,
      "SELECT * FROM run_failures WHERE fingerprint = ? ORDER BY created_at, id",
      FailureFingerprintSchema.parse(fingerprint),
    ),
    countByFingerprint: (fingerprint: string) => CountRowSchema.parse(connection.prepare(`
          SELECT count(*) AS count FROM run_failures WHERE fingerprint = ?
        `).get(FailureFingerprintSchema.parse(fingerprint))).count,
  });
}

function insertDryRunScenarioResult(connection: OutcomeConnection, input: unknown) {
  const record = DryRunScenarioResultSchema.parse(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("dryrun_results", () => {
    const existing = connection.readRecord(
      "dryrun_results",
      record.resultId,
      DryRunScenarioResultSchema,
    );
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) {
        throw new Error(`dry-run scenario result ${record.resultId} already exists with different content`);
      }
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    if (record.execution.state === "started") {
      const run = connection.readRecord("runs", record.execution.runId, RunRecordSchema);

      const expectedDryRun = record.execution.arm !== "live-read";
      if (run === undefined
        || run.envelope.dryRun !== expectedDryRun
        || run.envelope.workflow !== record.workflow
        || run.envelope.traceId !== record.execution.traceId) {
        throw new Error(
          `dry-run scenario result ${record.resultId} does not match its dry-run execution`,
        );
      }
    }
    const result = connection.prepare(`
              INSERT INTO dryrun_results
                (id, scenario_id, workflow, subject_label, manifest_digest, verdict,
                 execution_state, run_id, trace_id, wall_time_ms, payload_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
      record.resultId, record.scenarioId, record.workflow, record.subjectLabel,
      record.manifestDigest, record.verdict, record.execution.state,
      record.execution.state === "started" ? record.execution.runId : null,
      record.execution.state === "started" ? record.execution.traceId : null,
      record.wallTimeMs, json, record.recordedAt,
    );
    return {
      result: Object.freeze({ state: "inserted" as const, record }),
      changes: sqliteChanges(result.changes),
    };
  });
}

function createDryRunScenarioResultRepository(connection: OutcomeConnection): AuthorityRepositories["dryRunScenarioResults"] {
  return Object.freeze({
    insert: (input: unknown) => insertDryRunScenarioResult(connection, input),
    get: (resultId: string) => connection.readRecord(
      "dryrun_results",
      resultId,
      DryRunScenarioResultSchema,
    ),
    list: () => Object.freeze(connection.prepare(`
          SELECT * FROM dryrun_results ORDER BY created_at, id
        `).all().map((row) =>
      connection.parseNativeRow("dryrun_results",row,DryRunScenarioResultSchema))),
  });
}

function selectConfirmedTransactions(connection: OutcomeConnection, input: TransactionSelection) {
  return connection.withReadSnapshot(() => {
    connection.validateExternalQuerySources();
    const native = connection.nativeOperations;
    const selected = native.selectTransactions(input);
    const events = selected.map(record => {
      const raw = connection.prepare("SELECT * FROM run_evidence WHERE id=?").get(record.eventId);
      const publication = native.readConfirmationPublication(record.operationId);
      if (publication === undefined) throw new Error("transaction-history-publication-missing");
      if (raw === undefined && (!native.authenticatedPublicationDeletion(record.runId,publication)
        || native.readTimelineRun(record.runId) !== undefined)) throw new Error("transaction-history-selection-missing");
      const event = raw === undefined ? publication.timeline : timelineEventFromRow(raw);
      if (event.payload.kind !== "operation-confirmed" || event.payload.facts.runId !== record.runId
        || event.payload.facts.confirmedAt !== record.confirmedAt || event.payload.facts.system !== record.system) throw new Error("transaction-history-selection-mismatch");
      return event;
    });
    return { events,eventIds:selected.map(record => record.eventId) };
  });
}

function getSettlement(connection: OutcomeConnection, runId: string, appliedVersion: number) {
  const id = RunIdSchema.parse(runId), version = PositiveIntSchema.parse(appliedVersion);
  return connection.readProjectedSettlement(`${id}:${String(version)}`, () => {
    const row = connection.nativeOperations.readRunSettlementRow(id,version);
    if (row === undefined) return undefined;
    const result = RunResultRecordSchema.parse(nativeOrdinaryRecordFromRow("run_results",row));
    const run = runSettlementContext(row);
    connection.nativeOperations.assertTerminalEvidenceOwner(result,CURRENT_READERS,run);
    return { run, result };
  });
}

function createRunResultRepository(connection: OutcomeConnection): AuthorityRepositories["runResults"] {
  return Object.freeze({
    getInitialSettlement: (runId: string) => {
      const row = connection.prepare("SELECT settlement_version FROM run_results WHERE run_id=? ORDER BY settlement_version LIMIT 1").get(RunIdSchema.parse(runId));
      return row === undefined ? undefined : getSettlement(connection,runId,z.object({ settlement_version: PositiveIntSchema }).parse(row).settlement_version);
    },
    refreshedSettlementVersion: (runId: string) => {
      const row = connection.nativeOperations.readRunSettlementRow(RunIdSchema.parse(runId));
      if (row === undefined) throw new Error("receipt-current-settlement-unavailable");
      const run = runSettlementContext(row);
      const prior = connection.prepare("SELECT 1 FROM run_results WHERE run_id=? AND settlement_version<? LIMIT 1").get(runId,run.version);
      return prior === undefined ? undefined : run.version;
    },
    get: (runId: string) => {
      const row = connection.nativeOperations.readRunSettlementRow(RunIdSchema.parse(runId));
      if (row === undefined) return undefined;
      const record = RunResultRecordSchema.parse(nativeOrdinaryRecordFromRow("run_results",row));
      connection.nativeOperations.assertTerminalEvidenceOwner(record,CURRENT_READERS,runSettlementContext(row));
      return record;
    },
    getSettlement: (runId: string, appliedVersion: number) => getSettlement(connection, runId, appliedVersion),
  });
}
function listDeletedRuns(connection: OutcomeConnection, selection: string, ...values: readonly string[]) {
  const rows = connection.prepare(`SELECT * FROM deleted_runs ${selection}`).all(...values);
  return Object.freeze(rows.map((row) => deletedRunFromRow(row).receipt));
}

function createSimpleRecordRepositories(connection: OutcomeConnection): Pick<AuthorityRepositories, "configSnapshots" | "deletedRuns" | "gateResults"> {
  return {
    gateResults: Object.freeze({
      insert: (input: unknown) => {
        const record = GateResultRecordSchema.parse(input);
        return connection.insertSimpleRecord("gate_results", { key: `${record.runId}:${record.gateId}`, input: record, schema: GateResultRecordSchema, createdAt: record.resolvedAt });
      },
      get: (recordKey: string) => connection.readRecord("gate_results", recordKey, GateResultRecordSchema),
      listByRun: (runId: string) => {
        const rows = connection.prepare(`
            SELECT * FROM gate_results
            WHERE run_id = ?
            ORDER BY created_at, id
          `).all(RunIdSchema.parse(runId));
        return Object.freeze(rows.map((row) => connection.parseNativeRow("gate_results",row,GateResultRecordSchema)));
      },
    }),
    configSnapshots: Object.freeze({
      insert: (input: unknown) => {
        const record = ConfigSnapshotWriteSchema.parse(input);
        return connection.insertSimpleRecord("settings_snapshots", { key: record.configSnapshotId, input: record, schema: ConfigSnapshotRecordSchema, createdAt: record.capturedAt });
      },
      get: (snapshotId: string) => connection.readRecord("settings_snapshots", snapshotId, ConfigSnapshotRecordSchema),
    }),
    deletedRuns: Object.freeze({
      get: (runId: string) => connection.readRecord("deleted_runs", RunIdSchema.parse(runId), DeletedRunRecordSchema),
      list: () => listDeletedRuns(connection, "ORDER BY deleted_at, run_id"),
      listStartedFrom: (workflow: string) => listDeletedRuns(connection, "WHERE workflow = ? AND json_extract(receipt_json, '$.sourceRunId') IS NOT NULL", WorkflowIdSchema.parse(workflow)),
      listByItem: (input: unknown) => {
        const { workflow, itemId } = RunItemQuerySchema.parse(input);
        return listDeletedRuns(connection, "WHERE workflow = ? AND item_id = ? ORDER BY attempt", workflow, itemId);
      },
    }),
  };
}

export function createRunOutcomeRepositories(connection: OutcomeConnection, hasFailedStart: HasFailedStart): RunOutcomeRepositories {
  return {
    runStateFacts: createRunStateFactRepository(connection, hasFailedStart),
    failures: createFailureRepository(connection),
    dryRunScenarioResults: createDryRunScenarioResultRepository(connection),
    confirmedTransactionSources: {
      countActivityConfirmations: (from, to) => connection.withReadSnapshot(() => {
        connection.validateExternalQuerySources();
        return connection.nativeOperations.countActivityConfirmations(from, to);
      }),
      select: input => selectConfirmedTransactions(connection, input),
    },
    runResults: createRunResultRepository(connection),
    ...createSimpleRecordRepositories(connection),
  };
}
