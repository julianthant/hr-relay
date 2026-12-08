import { createDashboardQueries, type DashboardQueries } from "./queries.js";
import { createDashboardTransport } from "./transport.js";

const UNSLOTTED_READS = new WeakMap<object, DashboardQueries>();

export function withUnslottedReads<T extends object>(client: T, input: Parameters<typeof createDashboardTransport>[0]): T {
  UNSLOTTED_READS.set(client, createDashboardQueries(createDashboardTransport({ ...input, tabId: null })));
  return client;
}

export const unslottedReads = (client: object): DashboardQueries | undefined => UNSLOTTED_READS.get(client);
