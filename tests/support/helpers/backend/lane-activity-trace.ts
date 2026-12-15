import { readLaneActivity } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-close.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

export function traceLaneActivity(boards: readonly Uint8Array[], names: readonly string[]) {
  const started = systemClock.monotonicMs();
  const entries: string[] = [];
  const seen: string[] = [];
  const note = (source: string, text: string) => { entries.push(`${String(Math.round(systemClock.monotonicMs() - started))} ms ${source}: ${text}`); };
  const sample = () => {
    boards.forEach((board, index) => {
      const activity = readLaneActivity(board);
      if (activity === seen[index]) return;
      seen[index] = activity;
      note(names[index] ?? `lane ${String(index)}`, activity);
    });
  };
  const timer = setInterval(sample, 2);
  return {
    mark: (label: string) => { sample(); note("test", label); },
    stop: () => {
      clearInterval(timer);
      sample();
      return entries.join("\n");
    },
  };
}

export async function withLaneTrace<Result>(trace: ReturnType<typeof traceLaneActivity>, run: () => Promise<Result>): Promise<Result> {
  try { return await run(); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nmodel-lane startup phases:\n${trace.stop()}`, { cause: error });
  } finally { trace.stop(); }
}
