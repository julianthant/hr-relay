import { z } from "zod";
import type { Clock } from "../../rules/time/clock.js";
import { leadingKebabToken } from "../failures/error-origins.js";
import { PREFLIGHT_CHECKS } from "../runtime/runtime-dependencies.js";
import { PreflightCheckIdSchema, type PreflightCheckId } from "./preflight-contract.js";
import { PreflightProviderFeaturesSchema } from "../../rules/preflight/preflight-semantics.js";
import type { PreflightRunner, PreflightDeadlineScheduler } from "./preflight.js";

export const PreflightObservationSchema = z.discriminatedUnion("state", [
  z.strictObject({ check: PreflightCheckIdSchema, state: z.literal("healthy"), summary: z.string().min(1), availableFor: PreflightProviderFeaturesSchema.optional() }),
  z.strictObject({
    check: PreflightCheckIdSchema,
    state: z.literal("unhealthy"),
    summary: z.string().min(1),
    impact: z.string().min(1),
  }),
]);

export class PreflightRunnerTimeoutError extends Error {
  constructor(readonly check: PreflightCheckId, readonly timeoutMs: number) {
    super(`preflight runner ${check} exceeded its registered ${String(timeoutMs)}ms timeout`);
    this.name = "PreflightRunnerTimeoutError";
  }
}

export function preflightRunnerTimeout(error: unknown): PreflightRunnerTimeoutError | undefined {
  if (error instanceof PreflightRunnerTimeoutError) return error;
  if (error instanceof AggregateError) {
    for (const failure of error.errors) {
      const nested = preflightRunnerTimeout(failure);
      if (nested !== undefined) return nested;
    }
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined || cause === error ? undefined : preflightRunnerTimeout(cause);
}

export async function executePreflightRunner(
  runner: PreflightRunner,
  signal: AbortSignal,
  clock: Clock,
  scheduler: PreflightDeadlineScheduler,
) {
  const check = PREFLIGHT_CHECKS.find(({ id }) => id === runner.check);
  if (check === undefined) throw new Error(`preflight runner names unknown check ${runner.check}`);
  if (check.runner !== runner.kind) throw new Error(`preflight runner ${runner.check} kind ${runner.kind} does not match ${check.runner}`);
  const deadlineMonotonicMs = clock.monotonicMs() + check.timeoutMs;
  const controller = new AbortController();
  const parentAbortError = (): Error => signal.reason instanceof Error
    ? signal.reason
    : new Error(`preflight runner ${runner.check} was aborted`);
  const forwardAbort = (): void => {
    controller.abort(parentAbortError());
  };
  if (signal.aborted) forwardAbort();
  signal.addEventListener("abort", forwardAbort, { once: true });
  let timedOut = false;
  const timeoutError = new PreflightRunnerTimeoutError(runner.check, check.timeoutMs);
  const deadline = scheduler.schedule(deadlineMonotonicMs, () => {
    timedOut = true;
    controller.abort(timeoutError);
  });
  let raw: z.input<typeof PreflightObservationSchema>;
  try {
    raw = await runner.run({
      signal: controller.signal,
      timeoutMs: check.timeoutMs,
      deadlineMonotonicMs,
      redaction: check.redaction,
    });
    if (timedOut) throw timeoutError;
    if (signal.aborted) throw parentAbortError();
  } catch (error) {
    if (timedOut) throw timeoutError;
    if (signal.aborted) throw parentAbortError();
    throw error;
  } finally {
    deadline.cancel();
    signal.removeEventListener("abort", forwardAbort);
  }
  const observation = PreflightObservationSchema.parse(raw);
  if (observation.check !== check.id) {
    throw new Error(`preflight runner ${runner.check} returned observation for ${observation.check}`);
  }
  return observation;
}

function incompleteObservation(check: PreflightCheckId, error: unknown): z.infer<typeof PreflightObservationSchema> {
  const reason = preflightRunnerTimeout(error) !== undefined ? "timeout"
    : (error instanceof Error ? leadingKebabToken(error.message) : undefined) ?? "error";
  return { check, state: "unhealthy", summary: `check did not complete (${reason})`, impact: "this check's result is unknown" };
}

export async function collectObservations(
  selectedChecks: readonly PreflightCheckId[],
  runners: ReadonlyMap<PreflightCheckId, PreflightRunner>,
  input: { clock: Clock; scheduler: PreflightDeadlineScheduler; incompleteAsFailure?: true },
  signal: AbortSignal,
) {
  const settlements = await Promise.allSettled(selectedChecks.map(async (check) => {
    const runner = runners.get(check);
    if (runner === undefined) throw new Error(`preflight authority runner ${check} vanished after composition`);
    const observation = executePreflightRunner(runner, signal, input.clock, input.scheduler);
    return input.incompleteAsFailure === true ? observation.catch((error: unknown) => { if (signal.aborted) throw error; return incompleteObservation(check, error); }) : observation;
  }));
  const observations: z.infer<typeof PreflightObservationSchema>[] = [];
  const failures: unknown[] = [];
  for (const settlement of settlements) {
    if (settlement.status === "fulfilled") observations.push(settlement.value);
    else {
      const failure: unknown = settlement.reason;
      failures.push(failure);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `preflight authority failed ${String(failures.length)} selected runners`,
      { cause: failures[0] },
    );
  }
  return observations;
}
