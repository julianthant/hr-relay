import { StatementSync } from "node:sqlite";
import { vi } from "vitest";
import { composeDashboardTimeline } from "../../../../../src/backend/app/composition/dashboard/timeline.js";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { DESCRIPTOR_SET_HASH } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";

export const COPY_OBSERVATION = `INSERT INTO run_evidence(id,workflow,run_id,kind,occurred_at,recorded_at,retention_date,retention_class,payload_json)
  SELECT ?,workflow,run_id,kind,occurred_at,recorded_at,retention_date,retention_class,
    json_set(payload_json,'$.eventId',?,'$.cursor',(SELECT seq+1 FROM sqlite_sequence WHERE name='run_evidence'))
  FROM run_evidence WHERE id=?`;
type Fixture = Awaited<ReturnType<typeof trustWorld>>;
export function fixtureProjection(f: Fixture, workerMembers?: Parameters<typeof createOperatorProjection>[0]["workerMembers"]) {
  return createOperatorProjection({ database: f.database, reader: f.service, clock: f.world.clock, stateRoot: f.profile.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: DESCRIPTOR_SET_HASH, descriptors: { resolve: () => personLookupDescriptor },
    ledger: createTransactionHistory(f.database.authority), ...(workerMembers === undefined ? {} : { workerMembers }) });
}

export function startFixtureTimeline(f: Fixture, projection: ReturnType<typeof createOperatorProjection>, startupCleanups: StartupCleanup[],
  options?: Partial<Pick<Parameters<typeof composeDashboardTimeline>[0], "logs" | "debugEvents">>) {
  const { database, world: { clock } } = f;
  const loggingRepository = database.authority.timelineEvents;
  return composeDashboardTimeline({ database, clock, projection, startupCleanups, admission: f.profile.admission, lifecycle: f.service,
    loggingRepository, debugEvents: createDebugEventWriter({ repository: loggingRepository, clock, build: "test" }), ...options });
}

export function countPositionReads() {
  const get = vi.spyOn(StatementSync.prototype, "get");
  return {
    counts() {
      const statements = get.mock.contexts.filter(statement => statement instanceof StatementSync).map(statement => statement.sourceSQL);
      return {
        data: statements.filter(sql => sql === "PRAGMA data_version").length,
        cursor: statements.filter(sql => sql === "SELECT seq FROM sqlite_sequence WHERE name=?").length,
        schema: statements.filter(sql => sql === "PRAGMA schema_version").length,
      };
    },
    reset: () => get.mockClear(),
    restore: () => get.mockRestore(),
  };
}
