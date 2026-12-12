import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import assert from "node:assert/strict";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { commandFromRow } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { vi } from "vitest";
import { measureJournal, observeProjectionValidations } from "./sqlite-column-decodes.js";
import type { RowValidations } from "./sqlite-row-validations.js";
import { observeHydration } from "./sqlite-read-audit.js";

function unseekedTableReads(plan: readonly string[]): string[] {
  return plan.filter(line => {
    const table = /^(?:SCAN|SEARCH) (?:(?:main|history)\.)?(commands|run_references)\b/u.exec(line)?.[1];
    if (!table) return false;
    const readsResult = line === `SCAN ${table}` || line.startsWith(`SEARCH ${table} USING AUTOMATIC `);
    if (readsResult && plan.includes(`CO-ROUTINE ${table}`) &&
      ["main", "history"].every(schema => plan.some(step => step.startsWith(`SEARCH ${schema}.${table} `)))) return false;
    return !/^SEARCH .*\([^)]*(?:\bid|run_id|row_key|<expr>)=\?/u.test(line);
  });
}

type Candidates = { rows: Record<string, unknown>[]; sql: string; key: string };
type Observation = {
  candidates: Record<string, unknown>[];
  projections: string[];
  hydration: ReturnType<typeof observeHydration>;
  parse: (text: string) => unknown;
};

function recordCandidates({ rows, sql, key }: Candidates, { candidates, projections, hydration, parse }: Observation) {
  const unique = new Set<string>();
  for (const row of rows) {
    assert.ok(typeof row.lookup_json === "string" && typeof row.id === "string");
    assert.ok(!unique.has(row.id), "each candidate is decoded once per key");
    unique.add(row.id);
    candidates.push(row);
    projections.push(row.lookup_json);
    const fields = sql.includes("json_array(id)") ? ["manifestId"] : ["targetId", "requestRunId", "resultRunId", "continuationOwnerRunId"];
    const lookup: unknown = parse(row.lookup_json);
    assert.ok(lookup && typeof lookup === "object" && fields.some(field => Reflect.get(lookup, field) === key),
      "a nested reference alone must not reach the lifecycle decoder");
    if (Reflect.get(lookup, "operation") === "delegation-retry") {
      const pause = lifecycleCommandId("delegation-manual-pause", row.id);
      hydration.pauseIds.add(pause);
    }
  }
}

type LookupRun = Readonly<{ envelope: { runId: string }; version: number; claimGeneration: number }>;

export function lookupRead(journal: AuthorityDatabase["authority"]["lifecycleJournal"], runs: readonly LookupRun[], manifests: readonly { manifestId: string }[], retryIds: readonly string[]) {
  return {
    runs: runs.map(run => {
      const id = run.envelope.runId;
      return {
        resume: journal.findRunResume(id, run.version), continuation: journal.findContinuationIssue(id),
        origin: journal.findRunOrigin(id), gate: journal.findGatePark(id, "unmatched-gate", run.version),
        cancellation: journal.findCancellation(id), refreshes: journal.listDelegationRefreshes(id),
        invocations: journal.listDelegationInvocations(id), admissions: journal.listDelegationAdmissions(id, run.claimGeneration),
        owner: journal.findDelegationOwner(id, run.claimGeneration, run.version),
        parentHolds: retryIds.map(commandId => journal.findDelegationParentHold(id, commandId, run.version)),
      };
    }),
    invocations: manifests.map(manifest => journal.findDelegationInvocation(manifest.manifestId)),
  };
}

function fixtureCandidates(database: DatabaseSync, runs: readonly LookupRun[], manifests: readonly { manifestId: string }[]) {
  const rows = database.prepare(`SELECT target_id, json_extract(request_json,'$.request.runId') AS requested,
    json_extract(outcome_json,'$.result.runId') AS result, json_extract(request_json,'$.request.continuationOwner.runId') AS owner,
    json_extract(request_json,'$.request.manifestId') AS manifest, json_extract(request_json,'$.operation') AS operation
    FROM commands WHERE family='run-lifecycle'`).all();
  let count = 0;
  for (const row of rows) {
    if (!["create", "retry", "recover", "resume", "delegation-retry", "worker-transition", "transition", "terminalize",
      "delegation-refresh", "delegation-invocation", "delegation-admission"].includes(String(row.operation))) continue;
    const keys = new Set([row.target_id, row.requested, row.result, row.owner]);
    count += runs.filter(run => keys.has(run.envelope.runId)).length;
    count += manifests.filter(entry => entry.manifestId === row.manifest).length;
  }
  return count;
}

export function fixtureCommands(database: DatabaseSync, runs: readonly LookupRun[], retryIds: readonly string[],
  manifests: readonly { manifestId: string }[]) {
  const invocation = database.prepare(`SELECT id FROM commands WHERE family='run-lifecycle'
    AND json_extract(request_json,'$.operation')='delegation-invocation'
    AND json_extract(request_json,'$.request.manifestId')=?`);
  const invocations = manifests.map(manifest => {
    const id = invocation.get(manifest.manifestId)?.id;
    assert.ok(typeof id === "string");
    return id;
  });
  const retries = database.prepare(`SELECT id FROM commands WHERE family='run-lifecycle'
    AND json_extract(request_json,'$.operation')='delegation-retry'
    AND json_extract(request_json,'$.request.sourceCommandId') IN (SELECT value FROM json_each(?))
    AND json_extract(request_json,'$.request.continuationOwner.runId') IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(retryIds), JSON.stringify(runs.map(run => run.envelope.runId)));
  const commands = retries.map(row => {
    assert.ok(typeof row.id === "string");
    return row.id;
  });
  const pause = database.prepare("SELECT id FROM commands WHERE id=?");
  const pauses = commands.map(id => lifecycleCommandId("delegation-manual-pause", id)).filter(id => pause.get(id) !== undefined);
  return { commands, pauses, invocations, candidates: fixtureCandidates(database, runs, manifests) };
}

export function lookupBudget(expected: ReturnType<typeof lookupRead>, fixture: ReturnType<typeof fixtureCommands>, archive = false) {
  const repeated = [...fixture.commands];
  const cached = [...fixture.pauses, ...fixture.invocations];
  const audits = new Set<string>(fixture.pauses);
  let bindings = fixture.commands.length + fixture.pauses.length;
  for (const run of expected.runs) {
    for (const audit of [run.resume, run.continuation]) {
      if (audit === undefined) continue;
      bindings++;
      repeated.push(audit.request.commandId);
      audits.add(audit.request.commandId);
    }
    for (const command of [run.origin, run.gate, run.cancellation, run.owner, ...run.refreshes, ...run.admissions]) {
      if (command !== undefined) repeated.push(command.commandId);
    }
    for (const command of run.invocations) cached.push(command.commandId);
  }
  assert.deepEqual(expected.invocations.map(command => command?.commandId), fixture.invocations);
  const resumes = expected.runs.filter(run => run.resume !== undefined).length;
  return {
    first: { commands: [...repeated, ...cached], audits: [...audits], bindings, archive, resumes, runs: expected.runs.length,
      manifests: fixture.invocations.length, candidates: fixture.candidates + Number(archive), pauses: fixture.commands.length },
    second: { commands: repeated, audits: [], bindings, runs: 0, candidates: 0, resumes, pauses: fixture.commands.length - fixture.pauses.length },
  };
}

function checkArchiveScan(prepareProjection: DatabaseSync["prepare"] | undefined) {
  assert.ok(prepareProjection);
  const rows = prepareProjection("EXPLAIN QUERY PLAN SELECT run_id FROM history.run_references NOT INDEXED").all();
  const plan = rows.map(row => typeof row.detail === "string" ? row.detail : "");
  assert.ok(unseekedTableReads(plan).some(line => /^SCAN (?:history\.)?run_references\b/u.test(line)));
}

function candidateCommand(candidates: readonly Record<string, unknown>[]) {
  const { lookup_json, ...command } = candidates[0];
  assert.ok(lookup_json);
  return command;
}

function planInspector(sqlite: Parameters<typeof observeHydration>[0]) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const explain: (this: StatementSync) => ReturnType<StatementSync["all"]> = sqlite.StatementSync.prototype.all;
  const scans: string[] = [];
  function inspect(database: DatabaseSync, sql: string) {
    const plan = explain.call(prepare.call(database, `EXPLAIN QUERY PLAN ${sql}`)).map(row => typeof row.detail === "string" ? row.detail : "");
    if (unseekedTableReads(plan).length > 0) scans.push(`${sql}\n${plan.join("\n")}`);
  }
  return { scans, inspect, prepare };
}

export function observeJournalLookups(sqlite: Parameters<typeof observeHydration>[0], options: {
  projectionSchemas: Parameters<typeof observeProjectionValidations>[0]; validations: RowValidations;
},
  passes: number, fault?: "request_json" | "unlisted_json") {
  const { DatabaseSync } = sqlite;
  const { scans, inspect, prepare } = planInspector(sqlite);
  const hydration = observeHydration(sqlite, passes);
  let prepareProjection: typeof prepare | undefined;
  const projectedStatements = new Map<string, StatementSync>();
  const parse = JSON.parse.bind(JSON);
  const decoded = vi.spyOn(JSON, "parse");
  const candidates: Record<string, unknown>[] = [];
  let decodeCache = false;
  const commandRow = () => candidateCommand(candidates);
  const validations = observeProjectionValidations(options.projectionSchemas);
  const read = measureJournal(decoded.mock.calls, candidates, hydration, { validations: options.validations, fault });
  const reads = new Map<string, number>(), projections: string[] = [], statements: string[] = [];
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const { statement, tables } = hydration.prepare(this, sql);
    if (tables.has("commands") || tables.has("run_references")) inspect(this, sql);
    if (/\bAS lookup_json\b/u.test(sql)) {
      prepareProjection = prepare.bind(this);
      statements.push(sql);
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const [key, ...parameters] = args;
        assert.ok(typeof key === "string");
        projectedStatements.set(key, statement);
        reads.set(key, (reads.get(key) ?? 0) + 1);
        const rows = all(key, ...parameters);
        recordCandidates({ rows, sql, key }, { candidates, projections, hydration, parse });
        if (decodeCache) commandFromRow(commandRow());
        return rows;
      };
    }
    return statement;
  });
  return { read, reads, statements, scans, projections, projectedStatements, repeatValidation: () => validations.repeat(),
    commandRow, decodeCacheEntry() { decodeCache = true; },
    checkArchiveScan: () => checkArchiveScan(prepareProjection), checkBudget() {
      hydration.check(reads);
      assert.equal(statements.length, reads.size, "one prepare per distinct key in the snapshot");
      validations.check(candidates);
      const projected = new Set(projections);
      const parses = decoded.mock.calls.flatMap(([text]) => projected.has(text) ? [text] : []);
      assert.deepEqual(parses.sort(), projections.sort(), "one production decode per row");
    }, restore: () => { spy.mockRestore(); decoded.mockRestore(); validations.restore(); hydration.restore(); } };
}
