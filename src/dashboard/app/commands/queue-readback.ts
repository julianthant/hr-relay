import type { DashboardDayWire, QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { DashboardClient } from "../../client/index.js";

export interface QueueReadback {
  readonly current: DashboardDayWire;
  readonly readRow: (runId: string) => Promise<QueueSurfaceWire | undefined>;
  readonly days: () => readonly DashboardDayWire[];
}

const rowIn = (wire: DashboardDayWire, runId: string): QueueSurfaceWire | undefined => wire.queueSurfaces.find(row => row.runId === runId);

async function livePartition(client: DashboardClient, runId: string): Promise<string | undefined> {
  let history = await client.itemAttemptHistory(runId);
  while (history.state === "available") {
    const entry = history.page.entries.find(candidate => candidate.runId === runId);
    if (entry?.disposition === "live") return entry.partitionDay;
    if (history.page.nextCursor === null) return undefined;
    history = await client.itemAttemptHistory(runId, { cursor: history.page.nextCursor });
  }
  return undefined;
}

export async function openQueueReadback(client: DashboardClient, day: string): Promise<QueueReadback> {
  const snapshots = new Map<string, DashboardDayWire>();
  const snapshot = async (partition: string): Promise<DashboardDayWire> => {
    const previous = snapshots.get(partition);
    if (previous !== undefined) return previous;
    const next = await client.dashboardDay(partition);
    snapshots.set(partition, next);
    return next;
  };
  const readRow = async (runId: string): Promise<QueueSurfaceWire | undefined> => {
    for (const wire of snapshots.values()) {
      const row = rowIn(wire, runId);
      if (row !== undefined) return row;
    }
    const partition = await livePartition(client, runId);
    return partition === undefined ? undefined : rowIn(await snapshot(partition), runId);
  };
  return { current: await snapshot(day), readRow, days: () => [...snapshots.values()] };
}
