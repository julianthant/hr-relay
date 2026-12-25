import { z } from "zod";
import { RunDeleteInputSchema } from "../../../../models/run/deleted-run.js";
import { type RunRecord } from "../../../../models/run/record.js";
import { ItemIdSchema, RunIdSchema, RunSessionIdSchema, TraceIdSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { inspectArtifactDeletionFile } from "../../artifacts/content-addressed-artifact-writer.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { runRecordFromRow } from "../run-record-row.js";
import { RunItemQuerySchema } from "../run-store-contracts.js";
import type { AuthorityConnection, AuthorityNativeOperations, AuthorityRunQueryOperations } from "./connection.js";

type RunQueryConnection = Pick<AuthorityConnection, "admission" | "authorityWrite" | "exec" | "prepare" | "reused" | "validateExternalQuerySources" | "withReadSnapshot">
  & Readonly<{
    nativeOperations: Pick<AuthorityNativeOperations, "assertConfirmationPublication" | "executeNativeRunDeletion"
      | "prepareNativeRunDeletion" | "runIndex" | "runSearch">;
    runQueries: AuthorityRunQueryOperations;
    runRows: Pick<AuthorityConnection["runRows"], "nextItemAttempt" | "nextWorkflowRunNumber" | "read">;
  }>;
type Runs = AuthorityRepositories["runs"];
type RunQueryRepository = Pick<Runs, "assertDeletionAllowed" | "countByTerminal" | "delete" | "findByTrace" | "get" | "listActiveOwners" | "listByItem"
  | "listByPauseState" | "listBySession" | "listByWorker" | "listByWorkflow" | "listChildren" | "listCurrentByWorkflow" | "listNonTerminal" | "listNotificationSourcePage" | "listPage"
  | "listParkedAtGate" | "listStartedFrom" | "listWorkflows" | "nextItemAttempt" | "nextWorkflowRunNumber" | "search">;

const RunPageInputSchema = z.strictObject({ workflow: z.string().optional(),
  offset: z.number().int().nonnegative(), limit: z.number().int().min(1).max(1001) });
const RunPageStateSchema = z.strictObject({ generation: z.number().int(), change_seq: z.number().int().nonnegative(),
  workflow: z.string().nullable() }).optional();

const WriteIntentIdRowSchema = z.strictObject({ id: z.string() });
const StartedFromRunSchema = z.strictObject({ sourceRunId: RunIdSchema, workflow: WorkflowIdSchema, itemId: ItemIdSchema });

function records(rows: readonly unknown[]): readonly RunRecord[] {
  return Object.freeze(rows.map((row) => runRecordFromRow(row)));
}

type RunPageState = NonNullable<z.output<typeof RunPageStateSchema>>;

function canonicalPageFresh(connection: RunQueryConnection, state: RunPageState | undefined, key: Readonly<{ generation: number; through: number }>, workflow: string | undefined): boolean {
  return state?.generation === key.generation && state.workflow === (workflow ?? null) && connection.runQueries.runRowsUnchanged(state.change_seq, key.through);
}

function rebuildCanonicalPage(connection: RunQueryConnection, key: Readonly<{ generation: number; through: number }>, workflow: string | undefined): void {
  connection.exec("DELETE FROM canonical_run_page; DELETE FROM canonical_run_page_state");
  connection.prepare(`INSERT INTO canonical_run_page SELECT row_number() OVER (
    ORDER BY CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(enqueued_at),id),id FROM runs ${workflow === undefined ? "" : "WHERE workflow=?"}`)
    .run(...(workflow === undefined ? [] : [workflow]));
  connection.prepare("INSERT INTO canonical_run_page_state VALUES(1,?,?,?)").run(key.generation, key.through, workflow ?? null);
}

function listPage(connection: RunQueryConnection, input: Readonly<{ workflow?: string; offset: number; limit: number }>): readonly RunRecord[] {
  const { workflow, offset, limit } = RunPageInputSchema.parse(input);
  connection.withReadSnapshot(() => { connection.validateExternalQuerySources(); });
  connection.exec(`CREATE TEMP TABLE IF NOT EXISTS canonical_run_page(position INTEGER PRIMARY KEY,run_id TEXT NOT NULL UNIQUE);
    CREATE TEMP TABLE IF NOT EXISTS canonical_run_page_state(id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL,
      change_seq INTEGER NOT NULL,workflow TEXT);`);
  connection.runQueries.assertOpen();
  const key = connection.runQueries.rawChangeKey();
  const state = RunPageStateSchema.parse(connection.prepare("SELECT generation,change_seq,workflow FROM canonical_run_page_state WHERE id=1").get());
  const page = { generation: key.authorityGeneration, through: connection.runQueries.changeLogHighWater() };
  if (!canonicalPageFresh(connection, state, page, workflow)) rebuildCanonicalPage(connection, page, workflow);
  else if (state?.change_seq !== page.through) connection.prepare("UPDATE canonical_run_page_state SET change_seq=? WHERE id=1").run(page.through);
  connection.runQueries.countTemporaryChanges(connection.runQueries.rawChangeKey().totalChanges - key.totalChanges);
  const sql = connection.runQueries.historyOwned()
    ? `SELECT r.* FROM runs r
      WHERE r.id IN (SELECT p.run_id FROM canonical_run_page p WHERE p.position>? AND p.position<=?)
      ORDER BY (SELECT p.position FROM canonical_run_page p WHERE p.run_id=r.id)`
    : `SELECT r.* FROM canonical_run_page p CROSS JOIN runs r ON r.id=p.run_id
      WHERE p.position>? AND p.position<=? ORDER BY p.position`;
  return records(connection.prepare(sql).all(offset, offset + limit));
}

function listNotificationSourcePage(connection: RunQueryConnection, input: Readonly<{ offset: number; limit: number }>): readonly RunRecord[] {
  const { offset, limit } = RunPageInputSchema.parse(input);
  return connection.withReadSnapshot(() => {
    connection.validateExternalQuerySources();
    return Object.freeze(connection.reused.prepare(`SELECT r.* FROM runs r
      WHERE r.state IN ('parked-gate','parked-write') OR (r.state='terminal' AND r.outcome='done' AND r.dry_run=0)
        OR EXISTS (SELECT 1 FROM run_failures f WHERE f.run_id=r.id) OR EXISTS (SELECT 1 FROM run_receipts x WHERE x.run_id=r.id)
      ORDER BY CASE r.priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(r.enqueued_at),r.id LIMIT ? OFFSET ?`).all(limit, offset).map(runRecordFromRow));
  });
}

function listNonTerminal(connection: RunQueryConnection): readonly RunRecord[] {
  return connection.withReadSnapshot(() => Object.freeze(connection.prepare(`SELECT * FROM runs ${connection.nativeOperations.runIndex("runs_nonterminal_idx")}
    WHERE state<>'terminal' OR json_extract(lifecycle_json,'$.lifecycle.state') IS NOT 'terminal'
    ORDER BY CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(enqueued_at),id`).all().map(runRecordFromRow)));
}

function countByTerminal(connection: RunQueryConnection): ReturnType<Runs["countByTerminal"]> {
  return connection.withReadSnapshot(() => {
    const one = (row: unknown): number => z.strictObject({ n: z.number().int() }).parse(row).n;
    const active = one(connection.prepare(`SELECT count(*) AS n FROM runs ${connection.nativeOperations.runIndex("runs_nonterminal_idx")}
      WHERE state<>'terminal' OR json_extract(lifecycle_json,'$.lifecycle.state') IS NOT 'terminal'`).get());
    return Object.freeze({ finished: one(connection.prepare("SELECT count(*) AS n FROM runs").get()) - active, active });
  });
}

function listActiveOwners(connection: RunQueryConnection, workflow: string): ReturnType<Runs["listActiveOwners"]> {
  return Object.freeze(connection.prepare(`
    SELECT owner_worker_id AS workerId, id AS runId FROM runs
    WHERE workflow = ? AND state IN ('claimed', 'validating', 'running')
  `).all(workflow).map((row) => Object.freeze(z.strictObject({
    workerId: z.string(), runId: z.string(),
  }).parse(row))));
}

function findByTrace(connection: RunQueryConnection, traceId: string): RunRecord | undefined {
  const parsed = TraceIdSchema.parse(traceId);
  const rows = connection.prepare(`
    SELECT * FROM runs
    WHERE trace_id = ?
    ORDER BY created_at, id
  `).all(parsed);
  if (rows.length === 0) return undefined;
  if (rows.length > 1) {
    throw new Error(`trace ${parsed} identifies ${String(rows.length)} runs; a trace id names exactly one`);
  }
  return runRecordFromRow(rows[0]);
}

function listParkedAtGate(connection: RunQueryConnection): readonly RunRecord[] {
  const rows = connection.prepare(`
    SELECT * FROM runs WHERE state = 'parked-gate' ORDER BY created_at, id
  `).all();
  return Object.freeze(rows.map((row) => {
    const record = runRecordFromRow(row);
    if (record.lifecycle.state !== "parked-gate") {
      throw new Error(
        `run ${record.envelope.runId} is stored under state 'parked-gate' but its record's lifecycle `
        + `reads ${record.lifecycle.state}; the runs row and its payload_json disagree`,
      );
    }
    return record;
  }));
}

function assertDeletionAllowed(connection: RunQueryConnection, input: unknown): void {
  const request = RunDeleteInputSchema.parse(input);
  const run = connection.runRows.read(request.runId);
  if (run === undefined) throw new Error("run-deletion-owner-missing");
  connection.nativeOperations.prepareNativeRunDeletion(run,request,ref => inspectArtifactDeletionFile(connection.admission,ref),"preflight");
}

function deleteRun(connection: RunQueryConnection, input: unknown): ReturnType<Runs["delete"]> {
  const request = RunDeleteInputSchema.parse(input);
  return connection.authorityWrite("runs", () => {
    const run = connection.runRows.read(request.runId);
    if (run === undefined) throw new Error("run-deletion-owner-missing");
    for (const row of connection.prepare("SELECT id FROM write_intents WHERE run_id=?").all(request.runId)) connection.nativeOperations.assertConfirmationPublication(WriteIntentIdRowSchema.parse(row).id);
    const prepared = connection.nativeOperations.prepareNativeRunDeletion(run,request,ref => inspectArtifactDeletionFile(connection.admission,ref));
    const record = connection.nativeOperations.executeNativeRunDeletion(prepared,step => { connection.runQueries.afterDeleteStep(request.runId, step); });
    connection.runQueries.purgeRunLogs(request.runId);
    return {result:record,changes:1 + record.removed.reduce((sum,entry) => sum + entry.rows,0)};
  });
}

function listByWorkflow(connection: RunQueryConnection, workflow: string): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT * FROM runs WHERE workflow = ? ORDER BY created_at, id
  `).all(workflow));
}

function listStartedFrom(connection: RunQueryConnection, workflow: string): ReturnType<Runs["listStartedFrom"]> {
  return Object.freeze(connection.prepare(`
    SELECT COALESCE(json_extract(envelope_json,'$.sourceBound.source.runId'), json_extract(envelope_json,'$.retryOf')) AS sourceRunId,
      workflow, item_id AS itemId FROM runs WHERE workflow = ?
      AND COALESCE(json_extract(envelope_json,'$.sourceBound.source.runId'), json_extract(envelope_json,'$.retryOf')) IS NOT NULL
    ORDER BY created_at, id
  `).all(workflow).map(row => Object.freeze(StartedFromRunSchema.parse(row))));
}

function listCurrentByWorkflow(connection: RunQueryConnection, workflow: string): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT t.* FROM runs AS t
    WHERE t.workflow = ?
      AND 1=1
    ORDER BY t.created_at, t.id
  `).all(workflow));
}

function listByPauseState(connection: RunQueryConnection, state: "requested" | "paused"): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT * FROM runs WHERE pause_state = ? ORDER BY created_at, id
  `).all(state));
}

function listByWorker(connection: RunQueryConnection, workerId: string): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT * FROM runs WHERE owner_worker_id = ? ORDER BY created_at, id
  `).all(WorkerIdSchema.parse(workerId)));
}

function listBySession(connection: RunQueryConnection, sessionId: string): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT * FROM runs WHERE batch_id = ? ORDER BY created_at, id
  `).all(RunSessionIdSchema.parse(sessionId)));
}

function listChildren(connection: RunQueryConnection, parentRunId: string): readonly RunRecord[] {
  return records(connection.prepare(`
    SELECT * FROM runs WHERE parent_id = ? ORDER BY created_at, id
  `).all(RunIdSchema.parse(parentRunId)));
}

function listByItem(connection: RunQueryConnection, input: unknown): readonly RunRecord[] {
  const query = RunItemQuerySchema.parse(input);
  return records(connection.prepare(`
    SELECT * FROM runs WHERE workflow = ? AND item_id = ? ORDER BY created_at, id
  `).all(query.workflow, query.itemId));
}

export function createRunQueryRepository(connection: RunQueryConnection): RunQueryRepository {
  const repository: RunQueryRepository = {
    get: (runId) => connection.runRows.read(runId),
    search: (input) => connection.withReadSnapshot(() => {
      connection.validateExternalQuerySources();
      return connection.nativeOperations.runSearch().search(input, connection.runQueries.authorityGeneration(), connection.runQueries.historyOwned());
    }),
    listPage: (input) => listPage(connection, input),
    listNonTerminal: () => listNonTerminal(connection),
    listNotificationSourcePage: (input) => listNotificationSourcePage(connection, input),
    countByTerminal: () => countByTerminal(connection),
    listByWorkflow: (workflow) => listByWorkflow(connection, workflow),
    listStartedFrom: (workflow) => listStartedFrom(connection, workflow),
    listActiveOwners: (workflow) => listActiveOwners(connection, workflow),
    listCurrentByWorkflow: (workflow) => listCurrentByWorkflow(connection, workflow),
    listByPauseState: (state) => listByPauseState(connection, state),
    listWorkflows: () => Object.freeze(connection.runQueries.runSummaryWorkflows()),
    findByTrace: (traceId) => findByTrace(connection, traceId),
    listByItem: (input) => listByItem(connection, input),
    nextItemAttempt: (input) => {
      const query = RunItemQuerySchema.parse(input);
      return connection.runRows.nextItemAttempt(query.workflow, query.itemId);
    },
    nextWorkflowRunNumber: (workflow) => connection.runRows.nextWorkflowRunNumber(workflow),
    listByWorker: (workerId) => listByWorker(connection, workerId),
    listBySession: (sessionId) => listBySession(connection, sessionId),
    listParkedAtGate: () => listParkedAtGate(connection),
    assertDeletionAllowed: (input) => { assertDeletionAllowed(connection, input); },
    delete: (input) => deleteRun(connection, input),
    listChildren: (parentRunId) => listChildren(connection, parentRunId),
  };
  return Object.freeze(repository);
}
