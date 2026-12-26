import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const timelineAccess = /\btimeline_events\b|\.timelineEvents\b|\breadTimelineRecords\b|#deps\.timeline\b|#foldState\b|#timelineCursor\b|\blastWorkerClaim\b|\bassertRunTimelineCompatible\b/u;
const stateReaders = [
  "backend/runs/projections/run-queue-projection.ts",
  "backend/runs/projections/run-state-presentation.ts",
  "backend/runs/projections/run-queue-projection/projection-activity.ts",
  "backend/runs/projections/run-queue-projection/projection-authority-fold.ts",
  "backend/runs/projections/run-queue-projection/projection-background-poll.ts",
  "backend/runs/projections/run-queue-projection/projection-day-builder.ts",
  "backend/runs/projections/run-queue-projection/projection-day-cache.ts",
  "backend/runs/projections/run-queue-projection/projection-day-reads.ts",
  "backend/runs/projections/run-queue-projection/projection-publications.ts",
  "backend/runs/projections/run-queue-projection/projection-row-evidence.ts",
  "backend/runs/projections/run-queue-projection/projection-row-pipeline.ts",
  "backend/runs/projections/run-queue-projection/projection-row-reads.ts",
  "backend/runs/projections/run-queue-projection/projection-row-startup.ts",
  "backend/runs/projections/run-queue-projection/projection-rows.ts",
  "backend/runs/projections/run-queue-projection/projection-worker-authority.ts",
  "backend/runs/projections/run-queue-projection/projection-worker-cards.ts",
  "backend/runs/projections/worker-cards.ts",
  "backend/storage/sqlite/run-state-facts.ts",
  "backend/storage/sqlite/run-summaries.ts",
  "backend/storage/sqlite/run-search-index.ts",
  "backend/runs/queries/notification-display.ts",
  "backend/app/composition/dashboard/notification-wiring.ts",
];
const source = (path: string) => ts.createSourceFile(path, readFileSync(join(REPO_ROOT, "src", path), "utf8"), ts.ScriptTarget.Latest, true);

it("keeps the state readers and Queue invalidation independent of timeline logs", () => {
  for (const path of stateReaders) assert.doesNotMatch(source(path).text, timelineAccess, path);

  const projection = source("backend/runs/projections/run-queue-projection.ts");
  const queue = projection.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "RunQueueProjection");
  assert.ok(queue && ts.isClassDeclaration(queue));
  for (const member of queue.members) {
    assert.doesNotMatch(member.getText(projection), timelineAccess, member.name?.getText(projection) ?? "Queue constructor");
  }
  assert.match(source("backend/runs/projections/run-queue-projection/projection-logs.ts").text, timelineAccess);

  const authority = source("backend/storage/sqlite/authority-database/dashboard-binding.ts");
  const daySources = authority.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "bindDashboard");
  assert.ok(daySources && ts.isFunctionDeclaration(daySources) && daySources.body);
  assert.match(daySources.getText(authority), /checkQueueDaySources: .*=> checkQueueDaySources\(session\(\)\.queueReadConnection, day, previous\)/u);
  assert.doesNotMatch(daySources.getText(authority), timelineAccess);

  const search = source("backend/runs/queries/search.ts");
  const queuedTitle = search.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "storedSearchQueuedTitle");
  assert.ok(queuedTitle);
  assert.doesNotMatch(queuedTitle.getText(search), timelineAccess);
});

const logDatabaseAccess = /\b(?:openTimelineLogReader|openDashboardLogReader|openLogDatabases|readLaneLogSources|readLogFiles)\b|\b(?:timeline|dashboard)\.db\b|\blogs\.(?:timeline|dashboard)\(/u;
const logDatabaseReaders = new Set([
  "backend/app/composition/dashboard/activity.ts",
  "backend/app/composition/dashboard/run-detail.ts",
  "backend/app/composition/dashboard/timeline.ts",
  "backend/app/composition/dashboard/timeline-log-views.ts",
  "backend/app/composition/explain-compose.ts",
  "backend/app/composition/profile-credential-inventory.ts",
  "backend/runs/queries/run-detail/read-lane.ts",
  "backend/storage/events/log-writer-thread.ts",
  "backend/storage/maintenance/isolated-library-import.ts",
  "backend/storage/sqlite/authority-database/read-only-inspections.ts",
  "backend/storage/sqlite/backup-inspection.ts",
  "backend/storage/sqlite/log-database-maintenance.ts",
  "backend/storage/sqlite/dashboard-background-read-worker.ts",
  "backend/storage/sqlite/dashboard-read-lane-worker.ts",
  "backend/storage/sqlite/dashboard-read-protocol.ts",
  "backend/storage/sqlite/profile-local-databases.ts",
  "backend/storage/sqlite/read-lane-admission.ts",
]);
const decisionReaders = [
  ...stateReaders,
  "backend/runs/start/rerun.ts",
  "backend/runs/start/rerun-evidence.ts",
  "backend/runs/start/rerun-source.ts",
  "backend/runs/start/rerun-values.ts",
  "backend/runs/start/rerun-value-source.ts",
  "backend/runs/start/rerun-value-steps.ts",
  "backend/runs/lifecycle/delegation-admission.ts",
  "backend/runs/lifecycle/delegation-children.ts",
  "backend/runs/lifecycle/delegation-invocation.ts",
  "backend/runs/lifecycle/delegation-observations.ts",
  "backend/runs/lifecycle/delegation-reuse.ts",
  "backend/runs/lifecycle/delegation-scope.ts",
  "backend/runs/workbooks.ts",
  "backend/runs/workbook-audit.ts",
  "backend/runs/workbook-events.ts",
  "backend/runs/workbook-operations.ts",
  "backend/runs/workbook-resolution.ts",
  "backend/runs/recovery/span-root-repair.ts",
];
const srcFiles = () => walkFiles(join(REPO_ROOT, "src"), { extensions: [".ts", ".tsx"] })
  .map(path => relative(join(REPO_ROOT, "src"), path).split(sep).join("/"));
const logDatabaseViolations = (files: readonly string[], read: (path: string) => string) => files
  .filter(path => !logDatabaseReaders.has(path) && logDatabaseAccess.test(read(path)));
const readSource = (path: string) => readFileSync(join(REPO_ROOT, "src", path), "utf8")
  .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");

it("opens the log databases only in the reviewed log readers, never from a state decision", () => {
  for (const path of decisionReaders) assert.doesNotMatch(readSource(path), logDatabaseAccess, path);
  assert.deepEqual(logDatabaseViolations(srcFiles(), readSource), []);
  for (const path of logDatabaseReaders) assert.ok(srcFiles().includes(path), `${path} is listed but missing`);
});

it("fails a decision reader that opens a log database", () => {
  const injected = "\nconst log = openTimelineLogReader(stateRoot, binding, 250);\n";
  for (const path of decisionReaders) {
    assert.deepEqual(logDatabaseViolations([path], file => readSource(file) + injected), [path], path);
  }
  assert.deepEqual(logDatabaseViolations(["backend/runs/start/rerun.ts"], () => 'readFileSync(join(root, "timeline.db"))'), ["backend/runs/start/rerun.ts"]);
});

it("does not route log mutations through the state authority", () => {
  const stateOwners = ["authority-database.ts", ...["change-position", "connection-scopes", "dashboard-binding",
    "execution-binding", "native-closure", "profile-custody", "run-deletion-files", "session-repositories",
    "write-confirmations"].map(name => `authority-database/${name}.ts`)];
  for (const owner of stateOwners) {
    const text = source(`backend/storage/sqlite/${owner}`).text;
    assert.doesNotMatch(text, /\bauthorityWrite\(\s*(?:this\.#|session\(\)\.)transactionConnection\s*,\s*["'](?:timeline_events|debug_events)["']/u);
    assert.doesNotMatch(text,
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:main\.)?(?:timeline_events|debug_events)\b/iu);
  }
  const repositories = source("backend/storage/sqlite/authority-database/native-repository-binding.ts");
  assert.doesNotMatch(repositories.text, /\bauthorityWrite\(\s*["'](?:timeline_events|debug_events)["']/u);
});

const logTableWriters = new Map([
  ["backend/storage/sqlite/profile-local-databases.ts", "timeline.db and dashboard.db, owned by the log writer"],
  ["backend/storage/sqlite/log-database-reconcile.ts", "the log files' reconcile and prune, run by the log writer"],
  ["backend/storage/sqlite/isolated-history-store.ts", "the history archive's own log"],
  ["backend/storage/sqlite/timeline-repository.ts", "migration 39 on a predecessor store"],
]);
const logTableWrite = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:main\.)?(?:timeline_events|debug_events)\b/iu;

it("writes no log row to state.db", () => {
  const writers = walkFiles(join(REPO_ROOT, "src"), { extensions: [".ts"] })
    .map(path => relative(join(REPO_ROOT, "src"), path).split(sep).join("/"))
    .filter(path => logTableWrite.test(readFileSync(join(REPO_ROOT, "src", path), "utf8")));
  assert.deepEqual(writers.filter(path => !logTableWriters.has(path)), []);
  const migrations = readFileSync(join(REPO_ROOT, "src/backend/storage/sqlite/migrations.ts"), "utf8");
  assert.match(migrations, /CHECK\(\$\{RUN_EVIDENCE_SQL\}\)/u);
  const repository = readFileSync(join(REPO_ROOT, "src/backend/storage/sqlite/timeline-repository.ts"), "utf8");
  assert.match(repository, /payload\.event\.t === "span\.ended" && payload\.event\.kind === "run"/u);
  assert.match(migrations, /"DROP TABLE timeline_events",\s*"DROP TABLE debug_events",/u);
});
