import { randomUUID } from "node:crypto";
import { BulkRunCommandRequestSchema, deriveBulkRunCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createOperatorQueueProjection } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { sqliteRunReader } from "../canonical-run-reader.js";
import assert from "node:assert/strict";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type RoundTrip = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function parkedSection({ database, clock, profile }: Pick<RoundTrip, "database" | "clock" | "profile">,
  descriptor: typeof writeFixtureDescriptor = writeFixtureDescriptor) {
  const reader = testRunService(database, clock);
  const descriptors = { resolve: (id: string) => id === WRITE_FIXTURE_WORKFLOW_ID ? descriptor : undefined };
  const projection = createOperatorProjection({ database, reader, descriptors, clock, stateRoot: profile.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const deps = createOperatorRunDetail({ database, projection, runReader: reader, stateRoot: profile.stateRoot,
    canonical: { database, reader, descriptors } });
  const section = buildGateParkSection(deps, WRITE_FIXTURE_RUN_ID, "parked-write");
  assert.ok(section.section === "parked-write");
  return section.payload;
}

export function queueFor({ database, clock, profile }: RoundTrip) {
  const queue = createOperatorQueueProjection({ database, clock, stateRoot: profile.stateRoot, appVersion: "0.1.0", reader: sqliteRunReader(database, clock),
    descriptors: { resolve: () => writeFixtureDescriptor }, descriptorSetHash: writeFixtureDescriptor.contractFingerprint, ledger: createTransactionHistory(database.authority) });
  queue.rebuildFromAuthority();
  return queue;
}

export async function assertStopRefused(harness: RoundTrip, projection: ReturnType<typeof queueFor>, version: number, detail: string) {
  const bulkCommandId = randomUUID();
  const request = BulkRunCommandRequestSchema.parse({ commandId: bulkCommandId, bulkCommandId, source: "dashboard", family: "run", type: "cancel",
    requestedAt: harness.clock.now().toISOString(), requestedBy: "local-operator", mode: "best-effort", targets: [{ runId: WRITE_FIXTURE_RUN_ID, expectedVersion: version }] });
  harness.database.authority.commands.acceptBulk({ bulkCommandId, request, requestFingerprint: deriveBulkRunCommandFingerprint(request) });
  const stop = await createDashboardCommandService({ kernel: harness.kernel, projection }).executeBulk(request);
  assert.ok(stop.state === "vector" && stop.results[0]?.outcome === "refused");
  assert.equal(stop.results[0].detail, detail);
}

export function assertDamagedBatch(harness: RoundTrip, sessionId: string, runId: string) {
  const rows = queueFor(harness).buildDashboardDayWire(harness.clock.todayLocal()).queueSurfaces;
  assert.equal(rows.filter(row => row.session.state === "present" && row.session.sessionId === sessionId).length, 2);
  assert.equal(rows.find(row => row.runId === WRITE_FIXTURE_RUN_ID)?.status, "blocked");
  assert.equal(rows.find(row => row.runId === runId)?.status, "queued");
}
