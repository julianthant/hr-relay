import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const timelineAccess = /\btimeline_events\b|\.timelineEvents\b|\breadTimelineRecords\b|#deps\.timeline\b|#foldState\b|#timelineCursor\b|\blastWorkerClaim\b|\bassertRunTimelineCompatible\b/u;
const stateReaders = [
  "backend/runs/projections/run-state-presentation.ts",
  "backend/runs/projections/worker-cards.ts",
  "backend/storage/sqlite/run-state-facts.ts",
  "backend/storage/sqlite/run-summaries.ts",
  "backend/storage/sqlite/run-search-index.ts",
  "backend/runs/queries/notification-display.ts",
  "backend/app/composition/dashboard/notification-wiring.ts",
];
const logMembers = new Set([
  "#timelineCursor", "#foldState", "logPosition", "runFold", "runLogSnapshot", "apply", "ingestFromTimeline", "#ingestTail",
  "pollBackground", "#foldEvent", "rebuildFromTimeline", "#finishLogRebuild", "#fold",
]);
const source = (path: string) => ts.createSourceFile(path, readFileSync(join(REPO_ROOT, "src", path), "utf8"), ts.ScriptTarget.Latest, true);

it("keeps the state readers and Queue invalidation independent of timeline logs", () => {
  for (const path of stateReaders) assert.doesNotMatch(source(path).text, timelineAccess, path);

  const projection = source("backend/runs/projections/run-queue-projection.ts");
  const queue = projection.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "RunQueueProjection");
  assert.ok(queue && ts.isClassDeclaration(queue));
  for (const member of queue.members) {
    const name = member.name?.getText(projection);
    if (name === undefined || !logMembers.has(name)) assert.doesNotMatch(member.getText(projection), timelineAccess, name ?? "Queue constructor");
  }

  const authority = source("backend/storage/sqlite/authority-database.ts");
  const store = authority.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "AuthorityDatabase");
  assert.ok(store && ts.isClassDeclaration(store));
  const daySources = store.members.find(member => member.name?.getText(authority) === "checkQueueDaySources");
  assert.ok(daySources);
  assert.doesNotMatch(daySources.getText(authority), timelineAccess);

  const search = source("backend/runs/queries/search.ts");
  const queuedTitle = search.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "storedSearchQueuedTitle");
  assert.ok(queuedTitle);
  assert.doesNotMatch(queuedTitle.getText(search), timelineAccess);
});

it("does not route log mutations through the state authority", () => {
  const state = source("backend/storage/sqlite/authority-database.ts");
  assert.doesNotMatch(state.text, /#authorityWrite\(\s*["'](?:timeline_events|debug_events)["']/u);
  assert.doesNotMatch(state.text,
    /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:main\.)?(?:timeline_events|debug_events)\b/iu);
});

// Writers of a table named like a log table that is not state.db: the log files, the history archive, and migration 39's predecessor step.
const logTableWriters = new Map([
  ["backend/storage/sqlite/profile-local-databases.ts", "timeline.db and dashboard.db, owned by the log writer"],
  ["backend/storage/sqlite/isolated-history-store.ts", "the history archive's own log"],
  ["backend/storage/sqlite/timeline-repository.ts", "migration 39 on a predecessor store"],
]);
const logTableWrite = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:main\.)?(?:timeline_events|debug_events)\b/iu;

it("writes no log row to state.db", () => {
  const writers = walkFiles(join(REPO_ROOT, "src"), { extensions: [".ts"] })
    .map(path => relative(join(REPO_ROOT, "src"), path).split(sep).join("/"))
    .filter(path => logTableWrite.test(readFileSync(join(REPO_ROOT, "src", path), "utf8")));
  assert.deepEqual(writers.filter(path => !logTableWriters.has(path)), []);
  // Run evidence is the only timeline table state.db keeps, and its schema admits evidence kinds alone.
  const migrations = readFileSync(join(REPO_ROOT, "src/backend/storage/sqlite/migrations.ts"), "utf8");
  assert.match(migrations, /CHECK\(\$\{RUN_EVIDENCE_SQL\}\)/u);
  const repository = readFileSync(join(REPO_ROOT, "src/backend/storage/sqlite/timeline-repository.ts"), "utf8");
  // Task spans stay log rows: the only span.ended state keeps is the run's own.
  assert.match(repository, /kind='span\.ended' AND json_extract\(payload_json,'\$\.payload\.event\.kind'\)='run'/u);
  assert.match(repository, /payload\.event\.t === "span\.ended" && payload\.event\.kind === "run"/u);
  assert.match(migrations, /"DROP TABLE timeline_events",\s*"DROP TABLE debug_events",/u);
});
