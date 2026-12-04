import type { MonotonicDeadlineHandle } from "../scheduling/deadline-scheduler.js";
import type { WorkerMemberView, WorkerPoolDependencies, WorkerProcessPort } from "./worker-pool.js";

export const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const EXCESS_IDLE_TIMEOUT_MS = 30_000;

export interface IdleWorker extends Pick<WorkerMemberView, "member"> {
  activity: WorkerMemberView["activity"];
  directive: WorkerMemberView["directive"];
  state: WorkerMemberView["state"];
  readonly pending: { readonly size: number };
  readonly port: Pick<WorkerProcessPort, "pid">;
  idleSince: number | undefined;
  idleTimer: MonotonicDeadlineHandle | undefined;
}

interface IdlePolicy<T extends IdleWorker> extends Pick<WorkerPoolDependencies, "clock" | "scheduler" | "hasQueuedWork" | "onFault"> {
  readonly records: ReadonlyMap<string, T>;
  stop(record: T): Promise<unknown>;
}

function isIdle(record: IdleWorker, now: number): boolean {
  record.idleTimer?.cancel();
  record.idleTimer = undefined;
  const idle = record.state === "running" && record.pending.size === 0
    && (record.activity?.state === "idle" || record.activity?.state === "paused");
  record.idleSince = idle ? record.idleSince ?? now : undefined;
  return idle;
}

function expireIdleWorker<T extends IdleWorker>(policy: IdlePolicy<T>, record: T, keepWarm: boolean): void {
  const { workflowId } = record.member;
  const fault = (error: unknown): void => { policy.onFault?.(record.member, error, record.port.pid); };
  try {
    if (keepWarm && record.directive === "run" && policy.hasQueuedWork?.(workflowId)) {
      record.idleSince = undefined;
      refreshIdleTimers(policy, workflowId);
      return;
    }
    void policy.stop(record).catch(fault);
  } catch (error) { fault(error); }
}

export function refreshIdleTimers<T extends IdleWorker>(policy: IdlePolicy<T>, workflowId: string): void {
  const now = policy.clock.monotonicMs();
  const idle = [...policy.records.values()].filter(record => record.member.workflowId === workflowId && isIdle(record, now));
  // Keep the most recently idle worker that can claim work.
  idle.sort((a, b) => Number(b.directive === "run") - Number(a.directive === "run") || (b.idleSince ?? now) - (a.idleSince ?? now));
  for (const [index, record] of idle.entries()) {
    const deadline = (record.idleSince ?? now) + (index === 0 ? WORKER_IDLE_TIMEOUT_MS : EXCESS_IDLE_TIMEOUT_MS);
    record.idleTimer = policy.scheduler.schedule(deadline, () => { expireIdleWorker(policy, record, index === 0); });
  }
}
