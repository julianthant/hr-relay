import { z } from "zod";
import { DashboardDayWireSchema,type DashboardDayWire } from "../../../models/dashboard/projection.js";
import { DashboardClientError, markDashboardRequestCancelled, protocolError } from "../errors.js";
import { parseOrThrow } from "./query-parse.js";
import type { DashboardTransport } from "../transport.js";


type BeforeRetry = () => Promise<void>;

export interface QueueQueries {

  dashboardDay(day: string, signal?: AbortSignal, beforeRetry?: BeforeRetry): Promise<DashboardDayWire>;
}

const DAY_READ_ATTEMPTS = 3;
const DAY_READ_RETRY_MS = 250;

function retryDelay(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, DAY_READ_RETRY_MS);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function retryableBusy(error: unknown): boolean {
  return error instanceof DashboardClientError && error.kind === "http" && error.status === 503 && error.retryable;
}

async function requestDay(transport: DashboardTransport, day: string, signal?: AbortSignal, beforeRetry?: BeforeRetry): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted && beforeRetry) markDashboardRequestCancelled(signal.reason);
    signal?.throwIfAborted();
    try { return await transport.requestJson(`/api/v1/dashboard?day=${day}`, signal === undefined ? undefined : { signal }); }
    catch (error) {
      if (!retryableBusy(error) || attempt === DAY_READ_ATTEMPTS) throw error;
      await retryDelay(signal);
      if (beforeRetry && !signal?.aborted) await beforeRetry();
    }
  }
}

export function createQueueQueries(transport: DashboardTransport): QueueQueries { return Object.freeze({

    async dashboardDay(day: string, signal?: AbortSignal, beforeRetry?: BeforeRetry): Promise<DashboardDayWire> {
      const parsedDay = z.iso.date().parse(day);
      const result = parseOrThrow(
        DashboardDayWireSchema,
        "GET /api/v1/dashboard",
        await requestDay(transport, parsedDay, signal, beforeRetry),
      );
      if (result.day !== parsedDay) throw protocolError("day-request-identity-mismatch");
      return result;
    }
}); }
