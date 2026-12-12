import { DashboardDayWireSchema, type DashboardDayWire } from "../../../../src/models/dashboard/projection.js";

export const EMPTY_DAY_DATE = "2026-08-03";

export const EMPTY_DAY: DashboardDayWire = DashboardDayWireSchema.parse({
  day: EMPTY_DAY_DATE,
  descriptorHash: "d".repeat(64),
  projectionGeneration: 7,
  snapshotCursor: "pc:1",
  monthCounts: [{ day: EMPTY_DAY_DATE, count: 0 }],
  workflowCounts: [],
  statusCounts: [],
  queueSurfaces: [],
  workerCards: [], workerAuthority: { state: "present", members: [] },
  workerPools: [],
});
