import { addAbortListener } from "node:events";
import type { LogWriterRequest } from "./log-mutations.js";

type QueuedRequest = Exclude<LogWriterRequest, { kind: "state-version" }>;

export type CommitWaiter = { through: number; committed(): void; failed(error: unknown): void };

function affectsRunLogs(request: QueuedRequest, runIds: ReadonlySet<string>): boolean {
  if (request.kind !== "append") return request.kind === "reconcile";
  const { mutation } = request;
  switch (mutation.kind) {
    case "append": {
      const { scope, payload } = mutation.record;
      return payload.kind !== "debug" && scope.kind === "run" && runIds.has(scope.runId);
    }
    case "purge-runs": return mutation.runIds.some(runId => runIds.has(runId));
    case "prune": return mutation.timelineBefore !== undefined;
  }
}

export function waitForLogCommit(waiters: Set<CommitWaiter>, through: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const deferred = Promise.withResolvers<void>();
  let abortListener: Disposable | undefined;
  const detach = () => {
    waiters.delete(waiter);
    abortListener?.[Symbol.dispose]();
  };
  const waiter: CommitWaiter = {
    through,
    committed() { detach(); deferred.resolve(); },
    failed(error) { detach(); deferred.reject(error); },
  };
  waiters.add(waiter);
  if (signal !== undefined) abortListener = addAbortListener(signal, () => waiter.failed(signal.reason));
  return deferred.promise;
}

export function waitForRunLogCommit(input: {
  pending: ReadonlyMap<number, { request: QueuedRequest }>; waiters: Set<CommitWaiter>; flush(): void;
},
  runIds: readonly string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const targets = new Set(runIds);
  let through = 0, drainThrough = 0;
  for (const { request } of input.pending.values()) {
    if (affectsRunLogs(request, targets)) through = request.sequence;
    if (request.kind !== "append") drainThrough = request.sequence;
  }
  if (through === 0) return Promise.resolve();
  const committed = waitForLogCommit(input.waiters, through, signal);
  if (drainThrough < through) input.flush();
  return committed;
}
