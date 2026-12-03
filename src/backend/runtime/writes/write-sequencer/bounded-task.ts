import { z } from "zod";
import { IsoInstantSchema, type TaskId } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { DataPointSchema, type DataPoint } from "../../../../rules/workflow/task-provenance.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import type { AnyTask, TaskLogger } from "../../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../../workflow-kit/task-registry.js";
import type { MonotonicDeadlineScheduler } from "../../scheduling/deadline-scheduler.js";

function observeRaceLoser(error: unknown): void {
  void error;
}

export function taskIndexOf(stores: TaskStoreRegistry): ReadonlyMap<string, AnyTask> {
  const index = new Map<string, AnyTask>();
  for (const store of stores.stores) {
    for (const task of Object.values(store.tasks)) index.set(task.contract.id, task);
  }
  return index;
}

export async function raceAbortable<Result>(
  operation: Promise<Result>,
  signal: AbortSignal,
  label: string,
): Promise<Result> {
  operation.catch(observeRaceLoser);
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted before it started`);
  }
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted`));
    };
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    removeAbort();
  }
}

export const RunnableTaskSchema = z.custom<(args: {
  input: unknown;
  ctx: Readonly<Record<string, unknown>>;
}) => Promise<unknown>>((value) => typeof value === "function", "task implementation requires run");

/* ── bounded task invocation + the shared idempotency-probe read ─────────── */

export interface BoundedTaskDeps {
  readonly clock: Clock;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  readonly log: TaskLogger;
}

export interface BoundedTaskRecordBatch {
  readonly recordedAt: string;
  readonly points: readonly DataPoint[];
}

interface BoundedTaskResult {
  readonly raw: unknown;
  readonly recorded: readonly DataPoint[];
}

type BoundedTaskSettlement =
  | Readonly<{ state: "fulfilled"; result: BoundedTaskResult }>
  | Readonly<{ state: "rejected"; error: unknown }>;

export interface BoundedTaskInvocation {
  /** The ordinary deadline/cancellation race used by non-fenced task lanes. */
  readonly bounded: Promise<BoundedTaskResult>;
  /** The callback itself, including a non-cooperative tail that ignores abort. */
  readonly settlement: Promise<BoundedTaskSettlement>;
}

export function beginBoundedTask(
  deps: BoundedTaskDeps,
  taskId: TaskId,
  signal: AbortSignal,
  run: (
    innerSignal: AbortSignal,
    recordData: (point: DataPoint | readonly DataPoint[]) => void,
  ) => Promise<unknown>,
  onRecord?: (batch: BoundedTaskRecordBatch) => void,
): BoundedTaskInvocation {
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const recorded: DataPoint[] = [];
  const recordData = (pointInput: DataPoint | readonly DataPoint[]): void => {
    const batch = Array.isArray(pointInput) ? pointInput : [pointInput];
    if (batch.length === 0) throw new Error(`task ${taskId} recordData batch cannot be empty`);
    const points = Object.freeze(batch.map((point) => DataPointSchema.parse(point)));
    recorded.push(...points);
    if (onRecord !== undefined) {
      // ONE wall-clock read per call. The sink reuses this instant for both
      // `ts` and `observedAt`; it never asks the clock again.
      const recordedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
      onRecord(Object.freeze({ recordedAt, points }));
    }
  };
  const controller = new AbortController();
  const forwardAbort = (): void => {
    controller.abort(signal.reason instanceof Error ? signal.reason : new Error(`${taskId} was aborted`));
  };
  if (signal.aborted) forwardAbort();
  signal.addEventListener("abort", forwardAbort, { once: true });
  const deadline = deps.scheduler.schedule(
    deps.clock.monotonicMs() + deps.taskDeadlineMs,
    () => {
      controller.abort(new Error(
        `${taskId} exceeded its immutable ${String(deps.taskDeadlineMs)}ms task deadline`,
      ));
    },
  );
  const operation = Promise.resolve().then(() => run(controller.signal, recordData));
  const settlement: Promise<BoundedTaskSettlement> = operation.then(
    (raw) => ({ state: "fulfilled", result: { raw, recorded } }),
    (error: unknown) => ({ state: "rejected", error }),
  );
  const bounded = (async (): Promise<BoundedTaskResult> => {
    try {
      const raw = await raceAbortable(
        operation,
        controller.signal,
        taskId,
      );
      return { raw, recorded };
    } finally {
      deadline.cancel();
      signal.removeEventListener("abort", forwardAbort);
    }
  })();
  return { bounded, settlement };
}

/** Every task invocation races a mandatory injected monotonic deadline (ref execution-and-sessions ). */
export async function invokeBoundedTask(
  deps: BoundedTaskDeps,
  taskId: TaskId,
  signal: AbortSignal,
  run: (
    innerSignal: AbortSignal,
    recordData: (point: DataPoint | readonly DataPoint[]) => void,
  ) => Promise<unknown>,
  onRecord?: (batch: BoundedTaskRecordBatch) => void,
): Promise<BoundedTaskResult> {
  return await beginBoundedTask(
    deps,
    taskId,
    signal,
    run,
    onRecord,
  ).bounded;
}

export function taskCtx(
  taskId: TaskId,
  signal: AbortSignal,
  recordData: (point: DataPoint | readonly DataPoint[]) => void,
  log: TaskLogger,
) {
  return {
    signal,
    log,
    fail: (code: string, message: string, options?: Readonly<{
      subject?: string; transient?: boolean; cause?: unknown;
    }>): never => {
      throw new TaskError(taskId, code, message, options);
    },
    recordData,
  } as const;
}
