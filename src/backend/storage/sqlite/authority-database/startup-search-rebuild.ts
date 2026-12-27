import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "../../../../rules/time/clock.js";
import { readMetaRow } from "../authority-connection.js";
import { predecessorRunSearchSources } from "../authority-inspection.js";
import { inspectionRunReader } from "../authority-run-evidence.js";
import { createRunSearchIndex } from "../run-search-index.js";

export function rebuildStartupSearch(database: DatabaseSync, version: number, clock: Clock) {
  const index = createRunSearchIndex(database, predecessorRunSearchSources(database, version));
  const generation = readMetaRow(database).authority_generation, now = clock.now().toISOString();
  const readRun = inspectionRunReader(version);
  index.installTracking();
  let published = index.rebuild({ restart: true, limit: 500 }, generation, now, readRun);
  while (published.state === "building") published = index.rebuild({ limit: 500 }, generation, now, readRun);
  index.validateCoverage(readRun);
  return generation;
}
