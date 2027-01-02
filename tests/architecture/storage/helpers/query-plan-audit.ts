import "../../../perf/fake-keychain-entry.js";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { z } from "zod";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { crashRecoveryReads } from "../../../../src/backend/storage/sqlite/migrations.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { writeHistoryArchive } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { traceSqliteStatements } from "../../../perf/sqlite-statement-counter.js";
import { seedStorageReadFixture } from "../../../perf/storage-read-fixture.js";
import { commitOf, STORAGE_READS } from "../../../perf/storage-read-benchmark.js";
const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

export const PLAN_TABLES = Object.freeze(["runs", "commands", "command_audits", "run_checkpoints", "run_evidence", "timeline_events", "write_intents",
  "notifications", "artifacts", "diagnostic_snapshots"] as const);

export const MAINTENANCE_MODULES = Object.freeze({
  "src/backend/storage/sqlite/migrations.ts": "schema migrations rewrite whole tables once per upgrade",
  "src/backend/storage/sqlite/worker-custody-migration.ts": "migration 24 converts every slot and lease once",
  "src/backend/storage/sqlite/worker-custody-predecessor.ts": "reads a stopped pre-24 store for its upgrade",
  "src/backend/storage/sqlite/settings-record-conversion.ts": "migration 32 converts every settings record once",
  "src/backend/storage/sqlite/assistant-effort-migration.ts": "migration converts every assistant row once",
  "src/backend/storage/sqlite/assistant-grant-retirement.ts": "migration 29 retires the grant table once",
  "src/backend/storage/sqlite/evidence-schema-upgrade.ts": "the evidence upgrade reads every stored record once",
  "src/backend/storage/sqlite/pre-build-run-deletion.ts": "migration 22 deletes the pre-build runs once",
  "src/backend/storage/sqlite/storage-doctor.ts": "the storage doctor inspects every row of a stopped store",
  "src/backend/storage/sqlite/backup-service.ts": "a backup copies and verifies the whole store",
  "src/backend/storage/sqlite/backup-inspection.ts": "backup inspection verifies a whole copy",
  "src/backend/storage/sqlite/backup-inspection-worker.ts": "backup inspection verifies a whole copy",
  "src/backend/storage/sqlite/offline-restore.ts": "an offline restore replays a whole copy",
  "src/backend/storage/sqlite/restore-write-fences.ts": "a restore fences every preserved write once",
  "src/backend/storage/sqlite/upgrade-status.ts": "reads the upgrade journal of a stopped store",
} as const);

export const WHOLE_TABLE_READS: Readonly<Record<string, string>> = Object.freeze({
  "SELECT id, request_json, parent_id FROM commands ORDER BY id": "the whole-store check proves every command group link",
  "SELECT * FROM runs ORDER BY id": "the maintenance inventory, the doctor's span and timeline inspections, the evidence upgrade, the "
    + "application quit's activity proof and readRunSummaries, which has no dashboard caller, each read every run",
  "SELECT * FROM write_intents ORDER BY id": "the maintenance inventory, the evidence upgrade and the application quit's activity proof "
    + "read every write intent",
  "SELECT * FROM run_checkpoints ORDER BY run_id,node_id": "the evidence upgrade converts every checkpoint",
  "SELECT id, workflow, trace_id, version FROM runs ORDER BY id": "the doctor's preserved-evidence inspection reads every run",
  "SELECT count(*) AS n FROM runs": "the run-history status counts every run; the count reads one covering index and decodes no row",
  "SELECT * FROM runs": "run deletion proves no retained run references the deleted cascade",
  "SELECT id FROM runs": "a history archive built from a verified backup keeps the log rows of every archived run",
  "SELECT count(*) AS count FROM timeline_events": "a history archive build counts the log rows it copied from a verified backup",
  "SELECT * FROM history.timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor":
    "a changed archive identity requires replaying every eligible timeline event in order",
  "SELECT evidence.* FROM main.run_evidence evidence WHERE evidence.kind <> 'operation-confirmed' AND NOT EXISTS(SELECT 1 FROM main.deleted_runs WHERE run_id=evidence.run_id) ORDER BY evidence.cursor":
    "recovery replays retained non-confirmation run evidence for non-deleted runs, checking expired evidence individually, to restore the lost producer queue without reviving expired or deleted evidence",
  ["WITH span_peers AS MATERIALIZED ( SELECT cursor, CASE WHEN kind = 'span.ended' THEN lag(kind = 'span.ended' OR expires, 1, 1) OVER span ELSE lead(kind = 'span.ended' AND "
    + "expires, 1, 0) OVER span END AS peer_expires FROM ( SELECT cursor, kind, run_id, worker_id, workflow, payload_json, retention_class = 'ordinary' AND retention_date < ?1 "
    + "AS expires FROM timeline_events WHERE kind IN ('span.started', 'span.ended', 'run.claimed') ) WINDOW span AS (PARTITION BY run_id, worker_id, workflow, CASE WHEN kind = "
    + "'run.claimed' THEN 'run' ELSE json_extract(payload_json,'$.payload.event.kind') END, json_extract(payload_json,'$.payload.event.pid'), "
    + "json_extract(payload_json,'$.payload.event.attempt'), json_extract(payload_json,'$.payload.event.traceId'), json_extract(payload_json,'$.payload.event.spanPath'), "
    + "json_extract(payload_json,'$.payload.event.workerId'), json_extract(payload_json,'$.payload.event.claimGeneration') ORDER BY cursor) ) DELETE FROM timeline_events WHERE CASE WHEN "
    + "retention_class = 'ordinary' AND retention_date < ?1 AND cursor > ?2 AND kind <> 'gate.resolved' AND"
    + " cursor NOT IN (SELECT cursor FROM span_peers WHERE NOT peer_expires) THEN terminal_owner(run_id) ELSE 0 END"]:
    "the log writer's daily retention pairs every expiring span boundary in timeline.db before deleting either side",
  "SELECT r.* FROM runs r WHERE r.state IN ('parked-gate','parked-write') OR (r.state='terminal' AND r.outcome='done' AND r.dry_run=0) OR EXISTS (SELECT 1 FROM run_failures f WHERE f.run_id=r.id) OR EXISTS (SELECT 1 FROM run_receipts x WHERE x.run_id=r.id) ORDER BY CASE r.priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(r.enqueued_at),r.id LIMIT ? OFFSET ?":
    "the notification scan reads every run that can notify, filtered by state and by failure and receipt rows",
  "SELECT id,actor_id,payload_json,publications_json FROM notifications ORDER BY created_at,id":
    "a publication's source id lives in each row's publications array, which no column indexes; record schemas are out of this audit's reach",
});

export interface CollectedStatement { readonly sql: string; readonly sources: readonly string[] }
export interface PlannedStatement extends CollectedStatement { readonly plan: readonly string[] }

export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/gu, " ").trim();
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

function addStatement(statements: Map<string, Set<string>>, sql: string, source: string): void {
  const key = normalizeSql(sql);
  const sources = statements.get(key) ?? new Set<string>();
  sources.add(source);
  statements.set(key, sources);
}

export interface LiteralStatements {
  readonly statements: Map<string, Set<string>>;
  readonly tempDdl: readonly string[];
}

function collectTempDdl(sql: string, tempDdl: Set<string>): void {
  for (const statement of sql.split(";")) {
    if (/^\s*CREATE (?:TEMP TABLE\b|(?:UNIQUE )?INDEX (?:IF NOT EXISTS )?temp\.)/iu.test(statement)) {
      tempDdl.add(normalizeSql(statement));
    }
  }
}

export function literalStatements(): LiteralStatements {
  const statements = new Map<string, Set<string>>(), tempDdl = new Set<string>();
  for (const path of sourceFiles(join(REPOSITORY_ROOT, "src/backend")).sort()) {
    const file = relative(REPOSITORY_ROOT, path).replaceAll("\\", "/");
    if (file in MAINTENANCE_MODULES) continue;
    const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text, argument = node.arguments[0];
        if (argument !== undefined && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
          if (method === "prepare") addStatement(statements, argument.text, `${file}:${String(source.getLineAndCharacterOfPosition(argument.getStart()).line + 1)}`);
          if (method === "exec") collectTempDdl(argument.text, tempDdl);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { statements, tempDdl: [...tempDdl] };
}

const TRACED_RUNS = 30;
export async function tracedStatements(): Promise<Map<string, Set<string>>> {
  const statements = new Map<string, Set<string>>();
  const fixture = await seedStorageReadFixture(TRACED_RUNS);
  try {
    const record = (workload: string, work: () => void) => {
      for (const { sql } of traceSqliteStatements(work).statements) addStatement(statements, sql, `traced: ${workload}`);
    };
    const [run] = fixture.reader.authority.runs.listPage({ offset: 0, limit: 1 });
    if (run === undefined) throw new Error("The query audit needs a seeded run.");
    const { commands, lifecycleJournal, writeAttempts, writeIntents } = fixture.reader.authority;
    const { runId } = run.envelope;
    record("write intents by run", () => writeIntents.listByRun(runId));
    record("writeIntents.listOwned", () => writeIntents.listOwned(runId));
    record("writeIntents.listRetryableByRun", () => writeIntents.listRetryableByRun(runId));
    record("writeIntents.listForShutdown", () => writeIntents.listForShutdown());
    record("writeAttempts.latestForIntent", () => writeAttempts.latestForIntent(randomUUID()));
    record("commands.listSaveDecisions", () => commands.listSaveDecisions(runId, randomUUID()));
    record("commands.listRunBumpCommands", () => commands.listRunBumpCommands(runId));
    record("lifecycleJournal.readRunReceipts", () => lifecycleJournal.readRunReceipts([], randomUUID()));
    record("lifecycleJournal.findDelegationParentHold", () => lifecycleJournal.findDelegationParentHold(runId, randomUUID(), 1));
    record("lifecycleJournal.hasCompetingWriteTransition", () => lifecycleJournal.hasCompetingWriteTransition(runId, { commandId: randomUUID(), version: 1 }));
    for (const [id, read] of Object.entries(STORAGE_READS)) record(`dashboard ${id}`, () => { read.read(fixture); });
    for (const kind of ["heartbeat", "completion"] as const) {
      record(`worker ${kind}`, () => {
        const step = commitOf(fixture, kind);
        step.commit(0)();
        step.finish();
      });
      for (const [id, read] of Object.entries(STORAGE_READS)) record(`dashboard ${id} after a worker ${kind}`, () => { read.read(fixture); });
    }
  } finally {
    await fixture.close();
  }
  return statements;
}

export interface PlanScan { readonly table: string; readonly plan: string; readonly sql: string; readonly sources: readonly string[] }
export interface PlanAudit {
  readonly explained: number;
  readonly planned: readonly PlannedStatement[];
  readonly scans: readonly PlanScan[];
  readonly unexplained: readonly (CollectedStatement & { readonly error: string })[];
}

const PlanRowSchema = z.object({ detail: z.string() });
const NAMES_LISTED_TABLE = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(?:\\w+\\.)?(?:${PLAN_TABLES.join("|")})\\b`, "iu");

export function scannedTable(plan: string, sql: string): string | undefined {
  const scanned = /^SCAN (?:\w+\.)?(\w+)/u.exec(plan)?.[1];
  if (scanned === undefined || plan.includes("VIRTUAL TABLE")) return undefined;
  const aliased = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:\\w+\\.)?(\\w+)\\s+(?:AS\\s+)?${scanned}\\b`, "iu").exec(sql)?.[1];
  if (aliased !== undefined) return aliased;
  return new RegExp(`(?:\\b(?:FROM|JOIN|UPDATE)\\s+|,\\s*)(?:\\w+\\.)?${scanned}\\b`, "iu").test(sql) ? scanned : undefined;
}

export function limitBoundsScan(sql: string, plan: readonly string[]): boolean {
  const bare = sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//gu, match => match.startsWith("'") ? "''" : " ");
  let outer = bare;
  for (let inner = outer.replace(/\([^()]*\)/gu, "()"); inner !== outer; inner = outer.replace(/\([^()]*\)/gu, "()")) outer = inner;
  return /\bLIMIT\s+(?:\d+|\?\d*|[:@$]\w+)(?:\s+OFFSET\s+(?:\d+|\?\d*|[:@$]\w+))?\s*;?\s*$/iu.test(outer) && (bare.match(/\bSELECT\b/giu) ?? []).length === 1
    && !/\b(?:GROUP\s+BY|DISTINCT)\b|\b(?:count|sum|total|avg|min|max|group_concat|json_group_array|json_group_object)\s*\(/iu.test(outer)
    && !plan.some(line => line.startsWith("USE TEMP B-TREE"));
}

const IndexRowSchema = z.object({ name: z.string(), sql: z.string() });

export function auditPlans(database: DatabaseSync, collected: ReadonlyMap<string, ReadonlySet<string>>): PlanAudit {
  const listed = new Set<string>(PLAN_TABLES);
  const partial = new Set(database.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL").all()
    .map(row => IndexRowSchema.parse(row)).filter(index => /\bWHERE\b/iu.test(index.sql)).map(index => index.name));
  const scans: PlanScan[] = [], planned: PlannedStatement[] = [], unexplained: (CollectedStatement & { error: string })[] = [];
  let explained = 0;
  for (const [sql, sourceSet] of [...collected].sort(([a], [b]) => a.localeCompare(b))) {
    const sources = [...sourceSet].sort();
    const namesListed = NAMES_LISTED_TABLE.test(sql);
    let plan: string[];
    try {
      plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => PlanRowSchema.parse(row).detail);
    } catch (error) {
      if (namesListed) unexplained.push({ sql, sources, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    explained += 1;
    if (!namesListed) continue;
    planned.push({ sql, sources, plan });
    if (sql in WHOLE_TABLE_READS || limitBoundsScan(sql, plan)) continue;
    for (const line of plan) {
      const table = scannedTable(line, sql);
      const index = / USING (?:COVERING )?INDEX (\w+)/u.exec(line)?.[1];
      if (table !== undefined && listed.has(table) && (index === undefined || !partial.has(index))) scans.push({ table, plan: line, sql, sources });
    }
  }
  return { explained, planned, scans, unexplained };
}

export function boundedRecoveryPlan(name: string, plan: readonly string[]): boolean {
  const command = "SEARCH c USING INDEX sqlite_autoindex_commands_1 (id=?)";
  if (name === "auditPayloadsWithOutcome") {
    const audit = "SEARCH a USING INDEX command_audits_command_idx (command_id=?)";
    return isDeepStrictEqual(plan, [command, audit]) || isDeepStrictEqual(plan, [audit, command]);
  }
  if (name === "hasAttemptingPark") {
    return plan.length === 2 && /^SEARCH intent USING INDEX write_intents_\w+ \(status=\?\)$/u.test(plan[0] ?? "")
      && plan[1] === "SEARCH runs USING INDEX sqlite_autoindex_runs_1 (id=?)";
  }
  if (name !== "claimThroughLatest") return false;
  const references = "SEARCH r USING COVERING INDEX sqlite_autoindex_run_references_1 (run_id=? AND table_name=?)";
  const acquisition = "CO-ROUTINE acquisition";
  const order = "USE TEMP B-TREE FOR ORDER BY";
  return isDeepStrictEqual(plan, [acquisition, references, command, "SCAN acquisition", references, command, command, order])
    || isDeepStrictEqual(plan, [acquisition, "MATERIALIZE history", references, command, "SCAN history", "SCAN acquisition", "SCAN h", command, order]);
}

function collectRecoveryReads(database: DatabaseSync, collected: Map<string, Set<string>>): void {
  const reader = (name: keyof typeof crashRecoveryReads) => ({
    prepare(sql: string) {
      addStatement(collected, sql, `crashRecoveryReads.${name}`);
      return database.prepare(sql);
    },
  });
  crashRecoveryReads.auditPayloadsWithOutcome(reader("auditPayloadsWithOutcome"), "synthetic-command");
  crashRecoveryReads.claimThroughLatest(reader("claimThroughLatest"), "synthetic-run", 1);
  crashRecoveryReads.hasAttemptingPark(reader("hasAttemptingPark"));
}

export async function auditStoreQueryPlans(): Promise<PlanAudit> {
  const { statements: collected, tempDdl } = literalStatements();
  for (const [sql, sources] of await tracedStatements()) for (const source of sources) addStatement(collected, sql, source);
  const profile = await createBoundProfileFixture();
  try {
    AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 1000, migrationOwner: "store-query-plan-audit" },
      { clock: manualClock(new Date("2026-08-12T09:00:00.000Z")) }).close();
    openLogDatabases(profile.path, profile.stateRoot).close();
    const database = new DatabaseSync(profile.path);
    try {
      const history = join(profile.workspace, "query-plan-history.db");
      writeHistoryArchive(database, history, profile.admission.profileBinding, { at: IsoInstantSchema.parse("2026-08-12T09:00:00.000Z") });
      for (const [file, schema] of [["timeline.db", "timeline"], ["dashboard.db", "dashboard"]] as const) {
        database.prepare("ATTACH ? AS " + schema).run(join(profile.stateRoot, file));
      }
      database.prepare("ATTACH ? AS history").run(history);
      database.function("terminal_owner", { directOnly: true }, owner => Number(owner === null));
      for (const statement of tempDdl) database.exec(statement);
      collectRecoveryReads(database, collected);
      return auditPlans(database, collected);
    } finally {
      database.close();
    }
  } finally {
    await profile.close();
  }
}

export async function runStoreQueryPlanAudit(): Promise<void> {
  const audit = await auditStoreQueryPlans();
  const cell = (text: string) => text.replaceAll("|", "\\|");
  process.stdout.write([
    `# Store query plan audit: ${String(audit.explained)} statements planned, ${String(audit.planned.length)} name a listed table`, "",
    "| Table | Plan line | Statement | Sources |", "|---|---|---|---|",
    ...audit.scans.map(scan => `| ${scan.table} | \`${cell(scan.plan)}\` | \`${cell(scan.sql.slice(0, 200))}\` | ${scan.sources.join(", ")} |`), "",
    "## Not plannable on the current schema", "",
    ...audit.unexplained.map(entry => `- ${entry.sources.join(", ")}: ${entry.error} — \`${entry.sql.slice(0, 160)}\``), "",
  ].join("\n"));
}

const entryPath = process.argv[1];
if (entryPath !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entryPath))) {
  await runStoreQueryPlanAudit();
  process.stdout.write("", () => { process.exit(0); });
}
