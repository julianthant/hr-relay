import { DashboardClientError } from "../../client/errors.js";
import { unslottedReads, type DashboardClient } from "../../client/index.js";

export const READBACK_WAITS_MS: readonly number[] = [0, 250, 750, 1500];
const READBACK_READ_DEADLINE_MS = 3000;
export const RETRIED_READ_DEADLINE_MS = 10_000;

export async function withDeadline<T>(work: Promise<T>, ms = READBACK_READ_DEADLINE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("READBACK_DEADLINE")), ms); })]);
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

async function retriedRead<T>(read: () => Promise<T>, waits: readonly number[]): Promise<T> {
  let failure: unknown;
  for (const wait of waits) {
    if (wait > 0) await pause(wait);
    try { return await withDeadline(read(), RETRIED_READ_DEADLINE_MS); } catch (error) {
      if (!transientRead(error)) throw error;
      failure = error;
    }
  }
  throw failure;
}

export function readbackClient(client: DashboardClient, waits = READBACK_WAITS_MS): DashboardClient {
  const retried = <T>(read: () => Promise<T>) => retriedRead(read, waits), reads = unslottedReads(client) ?? client;
  return { ...client,
    runDetail: (...args) => retried(() => reads.runDetail(...args)),
    runSection: (...args) => retried(() => reads.runSection(...args)),
    dashboardDay: (...args) => retried(() => reads.dashboardDay(...args)),
    itemAttemptHistory: (...args) => retried(() => reads.itemAttemptHistory(...args)),
    applicationLifecycle: (...args) => retried(() => reads.applicationLifecycle(...args)),
    resumeCommandResult: (...args) => retried(() => reads.resumeCommandResult(...args)) };
}
