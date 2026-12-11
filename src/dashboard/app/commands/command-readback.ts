import { DashboardClientError } from "../../client/errors.js";
import { unslottedReads, type DashboardClient } from "../../client/index.js";

export const READBACK_WAITS_MS: readonly number[] = [0, 250, 750, 1500];
const READBACK_READ_DEADLINE_MS = 3000;
export const RETRIED_READ_DEADLINE_MS = 10_000;

export async function withDeadline<T>(work: Promise<T>, ms = READBACK_READ_DEADLINE_MS, expire?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error("READBACK_DEADLINE")); expire?.(); }, ms); })]);
  } finally { clearTimeout(timer); }
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function readBack<T>(read: () => Promise<T>, settled: (value: T) => boolean = () => true, waits = READBACK_WAITS_MS): Promise<T | undefined> {
  let last: T | undefined;
  for (const wait of waits) {
    await pause(wait);
    try { last = await withDeadline(read()); } catch { continue; }
    if (settled(last)) return last;
  }
  return last;
}

const transientRead = (error: unknown): boolean => error instanceof DashboardClientError
  && (error.kind === "network" || error.retryable);

async function retriedRead<T>(read: (signal: AbortSignal) => Promise<T>, waits: readonly number[]): Promise<T> {
  let failure: unknown;
  for (const wait of waits) {
    if (wait > 0) await pause(wait);
    const controller = new AbortController();
    try { return await withDeadline(read(controller.signal), RETRIED_READ_DEADLINE_MS, () => controller.abort()); } catch (error) {
      if (!transientRead(error)) throw error;
      failure = error;
    }
  }
  throw failure;
}

type ReadbackReads = Pick<DashboardClient, "runDetail" | "runSection" | "dashboardDay" | "itemAttemptHistory" | "applicationLifecycle" | "resumeCommandResult">;

export function readbackClient(client: DashboardClient, waits = READBACK_WAITS_MS): DashboardClient {
  const retried = <T>(read: (reads: ReadbackReads) => Promise<T>) => retriedRead(signal => read(unslottedReads(client, signal) ?? client), waits);
  return { ...client,
    runDetail: (...args) => retried(reads => reads.runDetail(...args)),
    runSection: (...args) => retried(reads => reads.runSection(...args)),
    dashboardDay: (...args) => retried(reads => reads.dashboardDay(...args)),
    itemAttemptHistory: (...args) => retried(reads => reads.itemAttemptHistory(...args)),
    applicationLifecycle: (...args) => retried(reads => reads.applicationLifecycle(...args)),
    resumeCommandResult: (...args) => retried(reads => reads.resumeCommandResult(...args)) };
}
