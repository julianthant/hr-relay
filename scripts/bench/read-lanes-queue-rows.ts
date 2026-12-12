import { DashboardDayWireSchema } from "../../src/models/dashboard/projection.js";
import { isQueueTopLevel, type QueueParent } from "../../src/models/dashboard/queue-parent.js";
import type { WorkflowSourcePolicy } from "../../src/models/config/dashboard-workflow-sources.js";
import { readWorkflowSource, WORKFLOW_SOURCES } from "../../src/dashboard/app/workflow-sources.js";

type G4QueueRow = Readonly<{ workflowId: string; parent: QueueParent | null }>;
export type G4DayRead = Readonly<{ day: string; status: number; queueSurfaces: readonly G4QueueRow[] }>;
export type G4QueueDayRows = Readonly<{ day: string; rows: number; selected: number; topLevel: number }>;
type G4Admission = Readonly<{
  days: readonly string[]; workflow: string; policy?: WorkflowSourcePolicy;
  readDays: (days: readonly string[]) => Promise<readonly G4DayRead[]>;
}>;

export function g4QueueDayRows(day: string, rows: readonly G4QueueRow[], workflow: string, policy: WorkflowSourcePolicy = WORKFLOW_SOURCES): G4QueueDayRows {
  const selected = rows.filter(row => row.workflowId === workflow);
  const drawn = selected.filter(row => isQueueTopLevel(row) && (row.parent !== null || readWorkflowSource(row.workflowId, policy) !== "hidden"));
  return { day, rows: rows.length, selected: selected.length, topLevel: drawn.length };
}

export class G4AdmissionError extends Error {
  override readonly name = "G4AdmissionError";
}

export async function admitG4Queue({ days, workflow, readDays, policy = WORKFLOW_SOURCES }: G4Admission): Promise<readonly G4QueueDayRows[]> {
  const source = readWorkflowSource(workflow, policy);
  if (source !== "served") throw new G4AdmissionError(`read-lanes-g4-workflow-not-served workflow=${workflow} source=${source}`);
  const reads = await readDays(days);
  const refused = reads.find(read => read.status !== 200);
  if (refused !== undefined) throw new G4AdmissionError(`read-lanes-g4-day-read-failed day=${refused.day} status=${String(refused.status)}`);
  const counted = reads.map(read => g4QueueDayRows(read.day, read.queueSurfaces, workflow, policy));
  const empty = counted.find(day => day.topLevel === 0);
  if (empty !== undefined) {
    throw new G4AdmissionError(`read-lanes-g4-workflow-has-no-queue-rows workflow=${workflow} day=${empty.day} rows=${String(empty.rows)} selected=${String(empty.selected)}`);
  }
  return counted;
}

export async function runG4Selection<Run, Result>({ runs, withMeasuredCopy, measure, ...admission }: G4Admission & Readonly<{
  runs: readonly Run[];
  withMeasuredCopy: <T>(use: (workspace: string, retainClone: () => void) => Promise<T>) => Promise<T>;
  measure: (run: Run, workspace: string, retainClone: () => void) => Promise<Result>;
}>): Promise<Result[]> {
  await admitG4Queue(admission);
  const results: Result[] = [];
  for (const run of runs) results.push(await withMeasuredCopy((workspace, retainClone) => measure(run, workspace, retainClone)));
  return results;
}

export async function fetchG4Days({ origin, session, days, timeoutMs }: {
  origin: string; session: string; days: readonly string[]; timeoutMs: number;
}): Promise<readonly G4DayRead[]> {
  return await Promise.all(days.map(async day => {
    const response = await fetch(`${origin}/api/v1/dashboard?day=${day}`, { headers: { "x-relay-session": session }, signal: AbortSignal.timeout(timeoutMs) });
    return { day, status: response.status, queueSurfaces: response.ok ? DashboardDayWireSchema.parse(await response.json()).queueSurfaces : [] };
  }));
}

export function g4DayEvidence(reads: readonly G4DayRead[], workflow: string) {
  return reads.map(read => read.status === 200 ? g4QueueDayRows(read.day, read.queueSurfaces, workflow) : { day: read.day, status: read.status });
}
