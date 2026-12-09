import type { Worker } from "node:worker_threads";

const LANE_CLOSE_GRACE_MS = 2_000;
const LANE_EXIT_PROOF_MS = 5_000;
const ACTIVITY_BYTES = 192;

export const createLaneActivity = (): Uint8Array => new Uint8Array(new SharedArrayBuffer(ACTIVITY_BYTES));

export function noteLaneActivity(board: Uint8Array, activity: string): void {
  board.fill(0);
  new TextEncoder().encodeInto(activity, board);
}

function readLaneActivity(board: Uint8Array): string {
  const end = board.indexOf(0);
  return new TextDecoder().decode(board.slice(0, end === -1 ? board.length : end)) || "unrecorded";
}

export function notedLaneLoads(board: Uint8Array, modules: ReadonlyMap<string, () => Promise<unknown>>): Map<string, () => Promise<unknown>> {
  return new Map([...modules].map(([module, load]) => [module, async () => {
    const name = `loading ${module.slice(module.lastIndexOf("/") + 1)}`;
    noteLaneActivity(board, name);
    await load();
    noteLaneActivity(board, "idle");
  }]));
}

async function exitsWithin(exit: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  const deadline = Promise.withResolvers<false>();
  const timer = setTimeout(() => deadline.resolve(false), timeoutMs);
  try { return await Promise.race([exit.then(() => true), deadline.promise]); }
  finally { clearTimeout(timer); }
}

interface ClosingLane {
  readonly name: string;
  readonly worker: Worker;
  readonly ready: boolean;
  readonly exited: Promise<void>;
  readonly activity: Uint8Array;
}

export async function closeReadLane(lane: ClosingLane, onForcedExit: ((error: Error) => void) | undefined): Promise<void> {
  const { name, worker, exited } = lane;
  let forceReason: Error | undefined;
  if (lane.ready) {
    const asked = readLaneActivity(lane.activity);
    try { worker.postMessage({ kind: "close" }); }
    catch (cause) { forceReason = new Error(`dashboard read lane shutdown delivery failed: ${name}`, { cause }); }
    if (forceReason === undefined) {
      if (await exitsWithin(exited, LANE_CLOSE_GRACE_MS)) return;
      forceReason = new Error(`dashboard read lane exceeded its graceful shutdown deadline: ${name} (asked to close while ${asked}; at the deadline ${readLaneActivity(lane.activity)})`);
    }
  }
  if (!await exitsWithin(Promise.all([worker.terminate(), exited]), LANE_EXIT_PROOF_MS)) {
    throw new Error(`dashboard read lane exit unobserved: ${name}`, { cause: forceReason });
  }
  if (forceReason === undefined) return;
  process.emitWarning(forceReason.message);
  onForcedExit?.(forceReason);
}
