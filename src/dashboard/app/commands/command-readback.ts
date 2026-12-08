import { DashboardClientError } from "../../client/errors.js";
import type { DashboardClient } from "../../client/index.js";

export const READBACK_WAITS_MS: readonly number[] = [0, 250, 750, 1500];
export const READBACK_READ_DEADLINE_MS = 3000;

export async function withDeadline<T>(work: Promise<T>, ms = READBACK_READ_DEADLINE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("READBACK_DEADLINE")), ms); })]);
  } finally { clearTimeout(timer); }
}

export async function readBack<T>(read: () => Promise<T>, settled: (value: T) => boolean = () => true, waits = READBACK_WAITS_MS): Promise<T | undefined> {
  let last: T | undefined;
  for (const wait of waits) {
    await new Promise(resolve => setTimeout(resolve, wait));
    try { last = await withDeadline(read()); } catch { continue; }
    if (settled(last)) return last;
  }
  return last;
}

const transientRead = (error: unknown): boolean => error instanceof DashboardClientError
  && (error.kind === "network" || error.retryable || error.status === 409 && error.code === "READ_SUPERSEDED");

async function retriedRead<T>(read: () => Promise<T>, waits: readonly number[]): Promise<T> {
  let failure: unknown;
  for (const wait of waits) {
    await new Promise(resolve => setTimeout(resolve, wait));
    try { return await read(); } catch (error) {
      if (!transientRead(error)) throw error;
      failure = error;
    }
  }
  throw failure;
}

export function readbackClient(client: DashboardClient, waits = READBACK_WAITS_MS): DashboardClient {
  const retried = <Args extends unknown[], T>(read: (...args: Args) => Promise<T>) => (...args: Args) => retriedRead(() => read(...args), waits);
  return { ...client, runDetail: retried(client.runDetail.bind(client)), runSection: retried(client.runSection.bind(client)), dashboardDay: retried(client.dashboardDay.bind(client)),
    itemAttemptHistory: retried(client.itemAttemptHistory.bind(client)), applicationLifecycle: retried(client.applicationLifecycle.bind(client)),
    resumeCommandResult: retried(client.resumeCommandResult.bind(client)) };
}
