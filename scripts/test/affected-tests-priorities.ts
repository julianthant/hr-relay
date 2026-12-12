const workflowExplorerTest = /^tests\/backend\/transports\/http\/routes\/explorer\.[^/]+\.integration\.test\.ts$/u;
const workflowFacts = "src/backend/assistant/plugins/workflows/facts.json";
const workflowFactsTest = "tests/backend/assistant/plugins/workflows/facts.integration.test.ts";
const schemaSources = new Set([
  "src/backend/storage/sqlite/authority-inspection.ts",
  "src/backend/storage/sqlite/migrations.ts",
  "src/backend/storage/sqlite/run-search-index.ts",
  "src/backend/storage/sqlite/run-state-facts.ts",
  "src/models/config/authority-schema-versions.ts",
]);
const schemaPredecessorTests = [
  "tests/backend/runs/lifecycle/run-record-service.authority-journal-and-settlement.integration.test.ts",
  "tests/backend/runs/queries/search.metadata-index.integration.test.ts",
  "tests/backend/runtime/writes/write-sequencer.claim-loss.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.worker-custody-boot.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.worker-custody-matrix.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.check-closure-store.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.aggregate-refresh.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.database-table-retirement.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.ocr-extractions.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.ocr-search.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.storage-upgrade.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.integration.test.ts",
  "tests/backend/storage/sqlite/run-store-contracts.write-sequencer.integration.test.ts",
  "tests/backend/storage/sqlite/worker-custody-migration.recovered-write.integration.test.ts",
  "tests/backend/storage/sqlite/worker-custody-predecessor.integration.test.ts",
  "tests/models/config/authority.integration.test.ts",
  "tests/models/events/timeline.integration.test.ts",
  "tests/rules/write-safety/write-safety.integration.test.ts",
];
const runStateSources = new Set([
  "src/backend/runs/projections/run-queue-projection.ts",
  "src/backend/runs/projections/run-state-presentation.ts",
  "src/backend/storage/events/timeline-reader.ts",
  "src/backend/storage/sqlite/run-state-facts.ts",
  "src/backend/storage/sqlite/run-summaries.ts",
  "src/backend/storage/sqlite/timeline-repository.ts",
]);
const runStateProjectionTests = [
  "tests/backend/runs/projections/run-queue-projection.incremental-day.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.served-queue-state.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.the-queue-row-s-ordinal-class-links.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.touched-runs.integration.test.ts",
  "tests/backend/runs/queries/activity-population.integration.test.ts",
  "tests/backend/runs/queries/ocr-record-members.integration.test.ts",
  "tests/backend/runs/queries/queue-summaries.integration.test.ts",
  "tests/backend/runs/queries/run-detail.checkpoint-read-bounds.integration.test.ts",
  "tests/backend/runs/queries/run-detail.run-queue-projection.integration.test.ts",
  "tests/backend/transports/http/routes/queue.integration.test.ts",
  "tests/backend/transports/http/routes/run-detail.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.change-envelope.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.lane-route.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.lane-snapshot.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.run-panel.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.snapshot-replay-and-backpressure.integration.test.ts",
  "tests/rules/runs/summary-derivation.activity-report.integration.test.ts",
];

export function prioritizeTests(changed: string[], files: ReadonlyMap<string, string>, distances: Map<string, number>): void {
  if (changed.some(file => runStateSources.has(file))) {
    for (const file of runStateProjectionTests) if (files.has(file)) distances.set(file, 0);
  }
  if (changed.includes("src/backend/storage/sqlite/emergency-contact-filing-retry.ts")) {
    distances.set("tests/workflows/emergency-contact/workflow.stop-during-filing.integration.test.ts", 0);
  }
  if (changed.some(file => file.startsWith("src/workflows/"))) {
    for (const file of files.keys()) if (workflowExplorerTest.test(file) || file === workflowFactsTest) distances.set(file, 0);
  }
  if (changed.includes(workflowFacts) && files.has(workflowFactsTest)) distances.set(workflowFactsTest, 0);
  if (changed.some(file => schemaSources.has(file))) {
    for (const file of schemaPredecessorTests) if (files.has(file)) distances.set(file, 0);
  }
}
