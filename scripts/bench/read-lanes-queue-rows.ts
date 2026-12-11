import { DashboardDayWireSchema } from "../../src/models/dashboard/projection.js";
import { isQueueTopLevel, type QueueParent } from "../../src/models/dashboard/queue-parent.js";

export type G4QueueDayRefused = Readonly<{ day: string; status: number }>;
export type G4QueueDayRows = Readonly<{ day: string; rows: number; selected: number; topLevel: number }>;

export function g4QueueDayRows(day: string, rows: readonly { readonly workflowId: string; readonly parent: QueueParent | null }[], workflow: string): G4QueueDayRows {
  const selected = rows.filter(row => row.workflowId === workflow);
  return { day, rows: rows.length, selected: selected.length, topLevel: selected.filter(isQueueTopLevel).length };
}

export function requireG4QueueRows(days: readonly (G4QueueDayRows | G4QueueDayRefused)[], workflow: string): void {
  const refused = days.find(day => "status" in day);
  if (refused !== undefined) throw new Error(`read-lanes-g4-day-read-failed day=${refused.day} status=${String(refused.status)}`);
  const empty = days.find(day => "topLevel" in day && day.topLevel === 0);
  if (empty !== undefined && "topLevel" in empty) {
    throw new Error(`read-lanes-g4-workflow-has-no-queue-rows workflow=${workflow} day=${empty.day} rows=${String(empty.rows)} selected=${String(empty.selected)}`);
  }
}

export async function readG4QueueRows({ origin, session, days, workflow, timeoutMs }: {
  origin: string; session: string; days: readonly string[]; workflow: string; timeoutMs: number;
}): Promise<readonly (G4QueueDayRows | G4QueueDayRefused)[]> {
  return await Promise.all(days.map(async day => {
    const response = await fetch(`${origin}/api/v1/dashboard?day=${day}`, { headers: { "x-relay-session": session }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { day, status: response.status };
    return g4QueueDayRows(day, DashboardDayWireSchema.parse(await response.json()).queueSurfaces, workflow);
  }));
}
