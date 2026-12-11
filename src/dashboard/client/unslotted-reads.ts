import { createDashboardQueries, type DashboardQueries } from "./queries.js";
import { createDashboardTransport, type FetchLike } from "./transport.js";

const UNSLOTTED_READS = new WeakMap<object, (signal?: AbortSignal) => DashboardQueries>();

function either(first: AbortSignal, second: AbortSignal): AbortSignal {
  const both = new AbortController(), stop = (): void => both.abort(first.aborted ? first.reason : second.reason);
  if (first.aborted || second.aborted) stop();
  else for (const signal of [first, second]) signal.addEventListener("abort", stop, { once: true });
  return both.signal;
}

export function withUnslottedReads<T extends object>(client: T, input: Parameters<typeof createDashboardTransport>[0]): T {
  const send: FetchLike = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const build = (fetchImpl: FetchLike): DashboardQueries => createDashboardQueries(createDashboardTransport({ ...input, tabId: null, fetchImpl }));
  const reads = build(send);
  UNSLOTTED_READS.set(client, signal => signal === undefined ? reads
    : build((url, init) => send(url, { ...init, signal: init?.signal == null ? signal : either(init.signal, signal) })));
  return client;
}

export const unslottedReads = (client: object, signal?: AbortSignal): DashboardQueries | undefined => UNSLOTTED_READS.get(client)?.(signal);
