import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import type { PredecessorRunRecord, RunRecord } from "../../../../models/run/record.js";
import { RunResultRecordSchema, terminalEvidenceResult } from "../../../../models/run/result.js";
import { RunEvidenceReceiptSchema } from "../../../../models/trust/evidence.js";
import { FailureRecordSchema } from "../../../../models/trust/failure.js";
import { CommandAuditRecordSchema } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { DuoCeremonyLeaseRecordSchema, type DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { authenticateParkedWriteRecheck } from "../../../../rules/write-safety/parked-resolution.js";
import { isFailedReadBack } from "../../../../rules/write-safety/write-authority-reason.js";
import { WriteIntentRecordSchema, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { NativeOrdinaryTable } from "../native-record-row.js";
import { runRecordFromRow } from "../run-record-row.js";
import type { readFailurePatternPage as readNativeFailurePatternPage } from "../run-search-index.js";
import { CURRENT_RUN_SETTLEMENT_SQL, type readRunSettlementRow } from "../run-settlement-row.js";
import { runStateFactFromRow } from "../run-state-facts.js";
import { dailyRecordsGroupSql, type createRunSummaries } from "../run-summaries.js";
import type { ArtifactOutboxStorageRecord } from "../storage-records.js";

export type ApplicationActivity = Readonly<{
  runs: PredecessorRunRecord[];
  writeIntents: WriteIntentRecord[];
  duoLeases: DuoCeremonyLeaseRecord[];
  pendingArtifacts: readonly ArtifactOutboxStorageRecord[];
}>;

export type ActivityReadState = { runPage: boolean };
export type ActivityReadConnection = Readonly<{
  state: ActivityReadState;
  prepare: DatabaseSync["prepare"];
  assertOpen(): void;
  readSnapshot<T>(read: () => T): T;
  authorityReadSnapshot<T>(read: () => T): T;
  validateSources(): void;
  parseNativeRow<Schema extends z.ZodType>(table: NativeOrdinaryTable, row: unknown, schema: Schema): z.infer<Schema>;
  listPendingArtifacts: AuthorityRepositories["artifactOutbox"]["listPending"];
  readFailure: AuthorityRepositories["failures"]["get"];
  readWriteAttempt: AuthorityRepositories["writeAttempts"]["get"];
  readCommand: AuthorityRepositories["commands"]["get"];
  readRunResult: AuthorityRepositories["runResults"]["get"];
  readRun: AuthorityRepositories["runs"]["get"];
  readParents: AuthorityRepositories["dependencies"]["parents"];
  retainedManifests(runId: string): readonly DelegationManifest[];
  waitState(run: RunRecord): ReturnType<AuthorityRepositories["dependencies"]["waitState"]>;
  workflows: ReturnType<typeof createRunSummaries>["workflows"];
  runIndex(index: "runs_day_idx" | "runs_workflow_day_idx"): string;
  assertSearchReady(): void;
  failurePage(through: string, after?: Parameters<typeof readNativeFailurePatternPage>[3]): ReturnType<typeof readNativeFailurePatternPage>;
  readSettlement(id: string): ReturnType<typeof readRunSettlementRow>;
}>;

export type ActivityPage = Readonly<{ workflow: string; limit: number; after?: readonly [string, string]; dailyGroup?: { workflow: string | null; edges: string } }>;

export type ActivityEvidenceSelection = { terminal: readonly string[]; people: readonly string[]; failures: readonly string[]; untitled: readonly string[] };

function readActiveRuns(connection: Pick<ActivityReadConnection, "prepare">): RunRecord[] {
  const pageSize = 500;
  const bounds = connection.prepare(`SELECT max(id) AS last, count(*) AS count FROM (
      SELECT id FROM runs WHERE id >= ? ORDER BY id LIMIT ?)`);
  const active = connection.prepare(`SELECT * FROM runs WHERE id BETWEEN ? AND ? AND (
      state <> 'terminal' OR (
        SELECT count(*) = 1 AND min(CASE lifecycle.type WHEN 'object' THEN (
          SELECT count(*) = 1 AND min(state.value IS 'terminal')
          FROM json_each(lifecycle.value) AS state WHERE state.key = 'state'
        ) ELSE 0 END)
        FROM json_each(runs.lifecycle_json) AS lifecycle WHERE lifecycle.key = 'lifecycle'
      ) IS NOT 1
    ) ORDER BY id`);
  const pageBounds = z.strictObject({ last: z.string().nullable(), count: z.number().int().nonnegative() });
  const runs: RunRecord[] = [];
  let after: string | undefined;
  for (;;) {
    const start = after ?? "";
    const { last, count } = pageBounds.parse(bounds.get(start, pageSize));
    if (last === null) return runs;
    for (const row of active.all(start, last)) {
      if (row.id === after) continue;
      if (row.state === "terminal") throw new Error("run row state does not match its whole-record JSON");
      runs.push(runRecordFromRow(row));
    }
    if (count < pageSize) return runs;
    after = last;
  }
}

const readDuoLeases = (connection: Pick<ActivityReadConnection, "prepare" | "parseNativeRow">): DuoCeremonyLeaseRecord[] => connection
  .prepare("SELECT * FROM auth_leases ORDER BY credential_key").all().map(row => connection.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema));

function readApplicationActivity(
  connection: Pick<ActivityReadConnection, "assertOpen" | "readSnapshot" | "prepare" | "parseNativeRow" | "listPendingArtifacts">,
  runScope: "all" | "non-terminal-runs" | "duo-leases" | "write-intents" = "all",
): ApplicationActivity | RunRecord[] | DuoCeremonyLeaseRecord[] | WriteIntentRecord[] {
  connection.assertOpen();
  return connection.readSnapshot(() => {
    if (runScope === "non-terminal-runs") return readActiveRuns(connection);
    if (runScope === "duo-leases") return readDuoLeases(connection);
    const writeIntents = connection.prepare("SELECT * FROM write_intents ORDER BY id").all()
      .map(row => connection.parseNativeRow("write_intents", row, WriteIntentRecordSchema));
    if (runScope === "write-intents") return writeIntents;
    return Object.freeze({
      runs: connection.prepare("SELECT * FROM runs ORDER BY id").all().map(runRecordFromRow),
      writeIntents,
      duoLeases: readDuoLeases(connection),
      pendingArtifacts: connection.listPendingArtifacts(),
    });
  });
}

function matchingReadBackFailure(
  connection: Pick<ActivityReadConnection, "readFailure">,
  intent: Extract<WriteIntentRecord, { status: "parked" }>, run: PredecessorRunRecord | undefined,
) {
  if (run?.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "failed" || run.lifecycle.failureId === undefined
    || run.envelope.workflow !== intent.workflowId || run.envelope.itemId !== intent.itemId || run.envelope.attempt !== intent.runAttempt) return undefined;
  const failure = connection.readFailure(run.lifecycle.failureId);
  if (failure?.code !== "RUN_READ_BACK_FAILED" || failure.taskId !== intent.taskId || failure.nodeId !== run.envelope.startAt
    || intent.bindingProof.afterPrepareSpanPath !== `${run.envelope.traceId}/${failure.nodeId}/prepare`) return undefined;
  return { run, failure, lifecycle: run.lifecycle };
}

export function failedReadBackWriteAttempts(
  connection: Pick<ActivityReadConnection, "prepare" | "parseNativeRow" | "readFailure" | "readWriteAttempt" | "readCommand" | "readRunResult">,
  activity: Readonly<{ runs: readonly PredecessorRunRecord[]; writeIntents: readonly WriteIntentRecord[] }>,
) {
  const runs = new Map(activity.runs.map(run => [run.envelope.runId, run]));
  return activity.writeIntents.flatMap(intent => {
    if (intent.status !== "parked" || intent.recheck !== undefined) return [];
    const match = matchingReadBackFailure(connection, intent, runs.get(intent.runId));
    if (match === undefined) return [];
    const { run, failure, lifecycle } = match;
    const attempt = connection.readWriteAttempt(intent.currentAttemptId);
    if (attempt?.outcome.state !== "parked" || !isFailedReadBack(attempt.outcome.authorityReason.code)
      || canonicalJsonStringify(failure.writeAuthorityReason) !== canonicalJsonStringify(attempt.outcome.authorityReason)) return [];
    const row = connection.prepare(`SELECT * FROM command_audits
        WHERE json_extract(payload_json,'$.request.target.runId')=?
          AND json_extract(payload_json,'$.request.type')='fail-read-back'
          AND json_extract(payload_json,'$.request.target.writeIntentId')=?
          AND json_extract(payload_json,'$.result.state')='applied'`).all(intent.runId, intent.writeIntentId)
      .map(candidate => connection.parseNativeRow("command_audits", candidate, CommandAuditRecordSchema))
      .find(audit => String(lifecycleCommandId("read-back-failure", audit.request.commandId)) === failure.failureId);
    if (row === undefined) return [];
    const { intent: authorized } = authenticateParkedWriteRecheck(row.writeResolution, attempt, connection.readCommand(row.request.commandId), row);
    const { recheck: _recheck, ...before } = authorized;
    if (canonicalJsonStringify({ ...before, version: before.version + 1, updatedAt: lifecycle.endedAt }) !== canonicalJsonStringify(intent)) return [];
    const result = connection.readRunResult(run.envelope.runId);
    if (result === undefined || terminalEvidenceResult(result)?.kind !== "failed-evidence") return [];
    return [intent.currentAttemptId];
  });
}

export function readFailurePatternPage(
  connection: Pick<ActivityReadConnection, "authorityReadSnapshot" | "validateSources" | "assertSearchReady" | "failurePage">,
  through: string, after?: Parameters<typeof readNativeFailurePatternPage>[3],
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    connection.assertSearchReady();
    return connection.failurePage(through, after);
  });
}

export function activityRunWorkflows(connection: Pick<ActivityReadConnection, "authorityReadSnapshot" | "validateSources" | "workflows">) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    return connection.workflows();
  });
}

function readActivityPageRows(connection: Pick<ActivityReadConnection, "prepare" | "runIndex">, from: string, to: string, page?: ActivityPage) {
  const { after, dailyGroup } = page ?? {};
  const group = dailyGroup === undefined ? "" : `AND (${dailyRecordsGroupSql}) ${dailyGroup.workflow === null ? "<>''" : "IN (?, '!')"}`;
  const groupArgs = dailyGroup === undefined ? [] : [dailyGroup.edges, ...(dailyGroup.workflow === null ? [] : [dailyGroup.workflow])];
  return (page === undefined
    ? connection.prepare(`SELECT * FROM runs ${connection.runIndex("runs_day_idx")}
            WHERE local_day BETWEEN ? AND ? ORDER BY workflow,local_day,id`).all(from, to)
    : connection.prepare(`SELECT r.* FROM runs AS r ${connection.runIndex("runs_workflow_day_idx")}
            WHERE workflow=? AND local_day<=? AND ${after === undefined ? "local_day>=?" : "(local_day,id)>(?,?)"}
            ${group} ORDER BY local_day,id LIMIT ?`).all(page.workflow, to, ...after ?? [from], ...groupArgs, page.limit))
    .map(row => ({ run: runRecordFromRow(row), localDay: z.iso.date().parse(row.local_day) }));
}

function unresolvedActivityParents(
  connection: Pick<ActivityReadConnection, "readRun" | "retainedManifests">,
  runs: ReturnType<typeof readActivityPageRows>,
) {
  const bindings = new Map<string, { traceId: string; manifests: readonly DelegationManifest[] }>();
  return runs.flatMap(({ run: { envelope } }) => {
    const parent = envelope.parent;
    if (parent === undefined) return [];
    let binding = bindings.get(parent.runId);
    if (binding === undefined) {
      const owner = connection.readRun(parent.runId);
      if (owner === undefined) throw new Error("activity-run-parent-unavailable");
      binding = { traceId: owner.envelope.traceId, manifests: connection.retainedManifests(parent.runId) };
      bindings.set(parent.runId, binding);
    }
    if (binding.traceId !== parent.tracePrefix) throw new Error("activity-run-parent-trace-mismatch");
    const edge = binding.manifests.filter(manifest => manifest.edgeId === parent.edgeId);
    const admitted = edge.some(manifest => manifest.children.some(child => child.childRunId === envelope.runId && child.childItemId === envelope.itemId));
    return admitted && edge.every(manifest => manifest.policy.visibility !== "linked") ? [] : [envelope];
  });
}

export function readActivityRuns(
  connection: Pick<ActivityReadConnection, "state" | "authorityReadSnapshot" | "validateSources" | "prepare" | "runIndex" | "readRun" | "retainedManifests" | "readParents" | "waitState">,
  from: string, to: string, page?: ActivityPage,
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const prior = connection.state.runPage;
    connection.state.runPage = page !== undefined;
    try {
      const runs = readActivityPageRows(connection, from, to, page);
      const unresolved = unresolvedActivityParents(connection, runs);
      const parents = connection.readParents(unresolved);
      for (const { runId } of unresolved) if (!parents.has(runId)) throw new Error("activity-run-parent-unavailable");
      return runs.map(({ run, localDay }) => {
        const parent = parents.get(run.envelope.runId);
        const topLevel = run.envelope.parent === undefined || (parent !== undefined && isQueueTopLevel({ parent }));
        const delegationWait = run.lifecycle.state === "queued" && topLevel ? connection.waitState(run) : null;
        return { run, localDay, topLevel, delegationWait };
      });
    } finally { connection.state.runPage = prior; }
  });
}

function selectCurrent(
  connection: Pick<ActivityReadConnection, "prepare" | "readSettlement">,
  { ids, receipts, paged }: Readonly<{ ids: readonly string[]; receipts: boolean; paged: boolean }>,
) {
  if (ids.length === 0) return [];
  if (paged) {
    if (!receipts) return ids.flatMap(id => {
      const settlement = connection.readSettlement(id);
      return settlement === undefined ? [] : [settlement];
    });
    const lookup = connection.prepare(`
            SELECT receipt.* FROM run_receipts receipt
            JOIN run_results settlement ON settlement.run_id=receipt.run_id AND settlement.settlement_version=receipt.settlement_version
            JOIN runs run ON run.id=settlement.run_id
            WHERE receipt.run_id=? AND settlement.run_id=? AND run.id=? AND ${CURRENT_RUN_SETTLEMENT_SQL}`);
    return ids.flatMap(id => lookup.all(id, id, id));
  }
  return connection.prepare(`
          SELECT ${receipts ? "receipt" : "settlement"}.* FROM json_each(?) selected
          CROSS JOIN runs run ON run.id=selected.value
          CROSS JOIN run_results settlement ON settlement.run_id=run.id
          ${receipts ? "CROSS JOIN run_receipts receipt ON receipt.run_id=run.id AND receipt.settlement_version=settlement.settlement_version" : ""}
          WHERE ${CURRENT_RUN_SETTLEMENT_SQL}`).all(JSON.stringify(ids));
}

export function readActivityEvidence(
  connection: Pick<ActivityReadConnection, "prepare" | "authorityReadSnapshot" | "validateSources" | "parseNativeRow" | "assertSearchReady" | "readSettlement">,
  input: ActivityEvidenceSelection, paged: boolean,
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const unique = <Row>(rows: readonly Row[], key: (row: Row) => string) => {
      const indexed = new Map(rows.map(row => [key(row), row]));
      if (indexed.size !== rows.length) throw new Error("activity-run-evidence-ambiguous");
      return indexed;
    };
    const failures = input.failures.length === 0 ? [] : connection.prepare(
      "SELECT * FROM run_failures WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(input.failures));
    const titles = new Map<string, string>();
    if (input.untitled.length > 0) {
      connection.assertSearchReady();
      const rows = connection.prepare(`SELECT fact.* FROM json_each(?) selected
          CROSS JOIN run_search source ON source.run_id=selected.value
          CROSS JOIN run_state_facts fact ON fact.run_id=source.run_id AND fact.kind='admitted'
          ORDER BY fact.run_id,fact.cursor`).all(JSON.stringify(input.untitled));
      for (const raw of rows) {
        const { runId, fact } = runStateFactFromRow(raw);
        if (fact.kind === "admitted" && fact.title !== null && fact.title !== "" && !titles.has(runId)) titles.set(runId, fact.title);
      }
    }
    return {
      receipts: unique(selectCurrent(connection, { ids: input.terminal, receipts: true, paged }).map(row => connection.parseNativeRow("run_receipts", row, RunEvidenceReceiptSchema)), row => row.runId),
      people: unique(selectCurrent(connection, { ids: input.people, receipts: false, paged }).map(row => connection.parseNativeRow("run_results", row, RunResultRecordSchema)), row => row.runId),
      failures: unique(failures.map(row => connection.parseNativeRow("run_failures", row, FailureRecordSchema)), row => row.failureId),
      titles,
    };
  });
}

export function bindApplicationActivity(connection: Parameters<typeof readApplicationActivity>[0]) {
  function read(runScope: "non-terminal-runs"): RunRecord[];
  function read(runScope: "duo-leases"): DuoCeremonyLeaseRecord[];
  function read(runScope: "write-intents"): WriteIntentRecord[];
  function read(runScope?: "all"): ApplicationActivity;
  function read(runScope: "all" | "non-terminal-runs" | "duo-leases" | "write-intents" = "all") {
    return readApplicationActivity(connection, runScope);
  }
  return read;
}
