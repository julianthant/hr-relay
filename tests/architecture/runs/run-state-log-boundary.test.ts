import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { REPO_ROOT } from "../support/helpers/guard-files.js";

const timelineAccess = /\btimeline_events\b|\.timelineEvents\b|\breadTimelineRecords\b|#deps\.timeline\b|#foldState\b|#timelineCursor\b|\blastWorkerClaim\b|\bassertRunTimelineCompatible\b/u;
const stateReaders = [
  "backend/runs/projections/run-state-presentation.ts",
  "backend/runs/projections/run-queue-projection/projection-activity.ts",
  "backend/runs/projections/run-queue-projection/projection-day-builder.ts",
  "backend/runs/projections/run-queue-projection/projection-day-cache.ts",
  "backend/runs/projections/run-queue-projection/projection-day-reads.ts",
  "backend/runs/projections/run-queue-projection/projection-row-evidence.ts",
  "backend/runs/projections/run-queue-projection/projection-row-pipeline.ts",
  "backend/runs/projections/run-queue-projection/projection-row-reads.ts",
  "backend/runs/projections/run-queue-projection/projection-rows.ts",
  "backend/runs/projections/run-queue-projection/projection-worker-cards.ts",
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
