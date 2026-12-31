import { DashboardStopSchema } from "../../../models/runtime/dashboard-control.js";
import type { RunningDashboard, RuntimeShutdownSignals } from "./runtime-composition.js";
import { TERMINAL_CLOSE_SIGNALS } from "../host/closed-terminal.js";

export class DashboardShutdownCompletedWithErrors extends AggregateError {}

export function processShutdownSignals(stopSignal: AbortSignal | undefined): RuntimeShutdownSignals {
  return {
    subscribe(handler): () => void {
      const onInterrupt = (): void => {
        handler("SIGINT");
      };
      const onTerminate = (): void => {
        handler("SIGTERM");
      };
      const onMessage = (message: unknown): void => {
        if (DashboardStopSchema.safeParse(message).success) onTerminate();
      };
      process.on("SIGINT", onInterrupt);
      process.on("SIGTERM", onTerminate);
      for (const signal of TERMINAL_CLOSE_SIGNALS) process.on(signal, onInterrupt);
      process.on("message", onMessage);
      process.on("disconnect", onTerminate);
      stopSignal?.addEventListener("abort", onTerminate);
      if (process.send !== undefined && !process.connected || stopSignal?.aborted === true) onTerminate();
      return (): void => {
        stopSignal?.removeEventListener("abort", onTerminate);
        process.removeListener("SIGINT", onInterrupt);
        process.removeListener("SIGTERM", onTerminate);
        for (const signal of TERMINAL_CLOSE_SIGNALS) process.removeListener(signal, onInterrupt);
        process.removeListener("message", onMessage);
        process.removeListener("disconnect", onTerminate);
      };
    },
  };
}


export async function ownDashboardUntilShutdown(
  compose: () => Promise<RunningDashboard>,
  signals: RuntimeShutdownSignals,
  started: (running: RunningDashboard) => () => void | Promise<void>,
  beginStop?: () => void,
): Promise<void> {
  let stopRequested = false;
  let resolveShutdown!: () => void;
  const shutdownRequested = new Promise<void>((resolve) => { resolveShutdown = resolve; });
  const dispose = signals.subscribe(() => {
    beginStop?.();
    stopRequested = true;
    resolveShutdown();
  });
  const failures: unknown[] = [];
  let running: RunningDashboard | undefined;
  try {
    running = await compose();
    const ready = started(running);
    const stopped = Promise.race([shutdownRequested, ...(running.shutdownRequested === undefined ? [] : [running.shutdownRequested]), ...(running.failure === undefined ? [] : [running.failure])]);
    if (!stopRequested) await Promise.race([Promise.resolve().then(ready), stopped]);
    await stopped;
  } catch (error) { failures.push(error); }
  beginStop?.();
  if (running !== undefined) {
    try { await running.stop(); }
    catch (error) {
      if (error instanceof DashboardShutdownCompletedWithErrors) process.exitCode = 1;
      else if (!failures.includes(error)) failures.push(error);
    }
  }
  try { dispose(); } catch (error) { if (!failures.includes(error)) failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "dashboard lifetime and closure failed", { cause: failures[0] });
}
