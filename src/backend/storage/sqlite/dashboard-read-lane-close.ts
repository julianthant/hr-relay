import { laneTrace, laneTracing, sampleModelThread, traceLaneDeadline } from "./lane-close-trace.js";
import { receiveMessageOnPort, type MessagePort, type Worker } from "node:worker_threads";

const LANE_CLOSE_GRACE_MS = 2_000;
const LANE_LOADING_GRACE_MS = 1_000;
const LANE_EXIT_PROOF_MS = 5_000;
const ACTIVITY_BYTES = 192;
const LOADING_ACTIVITY = "loading ";
const GENERATION_BYTES = Int32Array.BYTES_PER_ELEMENT;
const CLOSE_FLAG = GENERATION_BYTES + 2 * ACTIVITY_BYTES;
const BOARD_BYTES = CLOSE_FLAG + 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const createLaneActivity = (): Uint8Array => new Uint8Array(new SharedArrayBuffer(BOARD_BYTES));

export const modelCloseRequested = (board: Uint8Array): boolean => Atomics.load(board, CLOSE_FLAG) !== 0;

const activityGeneration = (board: Uint8Array) => new Int32Array(board.buffer, board.byteOffset, 1);
const slotStart = (generation: number) => GENERATION_BYTES + (generation & 1) * ACTIVITY_BYTES;

export function noteLaneActivity(board: Uint8Array, activity: string): void {
  const generation = activityGeneration(board);
  const next = Atomics.load(generation, 0) + 1;
  const start = slotStart(next);
  const slot = board.subarray(start, start + ACTIVITY_BYTES);
  slot.fill(0);
  encoder.encodeInto(activity, slot);
  Atomics.store(generation, 0, next);
  if (!/ (?:targets|rows|assembly) /u.test(activity)) laneTrace(`activity ${activity}`);
}

export function readLaneActivity(board: Uint8Array): string {
  const generation = activityGeneration(board);
  while (true) {
    const published = Atomics.load(generation, 0);
    const start = slotStart(published);
    const slot = board.slice(start, start + ACTIVITY_BYTES);
    if (published !== Atomics.load(generation, 0)) continue;
    const end = slot.indexOf(0);
    return decoder.decode(end === -1 ? slot : slot.subarray(0, end)) || "unrecorded";
  }
}

interface HeldMessages {
  readonly port: MessagePort;
  readonly accept: (input: unknown) => void;
}

export function notedLaneLoads(board: Uint8Array, modules: ReadonlyMap<string, () => Promise<unknown>>, held: HeldMessages): Map<string, () => Promise<unknown>> {
  if (board.byteLength !== BOARD_BYTES || board.byteOffset !== 0 || !(board.buffer instanceof SharedArrayBuffer)) throw new Error("read-lane-activity-invalid");
  return new Map([...modules].map(([module, load]) => [module, async () => {
    const name = LOADING_ACTIVITY + module.slice(module.lastIndexOf("/") + 1);
    noteLaneActivity(board, name);
    for (let next = receiveMessageOnPort(held.port); next !== undefined; next = receiveMessageOnPort(held.port)) held.accept(next.message);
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
  readonly worker: Pick<Worker, "postMessage" | "terminate">;
  readonly ready: boolean;
  readonly exited: Promise<void>;
  readonly activity: Uint8Array;
}

async function holdForRowPreparation(board: Uint8Array): Promise<void> {
  const armedAt = performance.now();
  laneTrace(`hold armed while ${readLaneActivity(board)}`);
  while (performance.now() - armedAt < 2_000) {
    const activity = readLaneActivity(board);
    if (activity.startsWith("read model notification-list row preparation ")) {
      laneTrace(`hold fired after ${Math.round(performance.now() - armedAt)} ms at ${activity}`);
      return;
    }
    await new Promise(resolve => { setTimeout(resolve, 2); });
  }
  laneTrace(`hold expired at ${readLaneActivity(board)}`);
}

export async function closeReadLane(lane: ClosingLane, onForcedExit: ((error: Error) => void) | undefined): Promise<void> {
  const { name, worker, exited } = lane;
  let forceReason: Error | undefined;
  if (lane.ready) {
    if (name === "model" && laneTracing()) await holdForRowPreparation(lane.activity);
    const asked = readLaneActivity(lane.activity);
    const askedAt = performance.now();
    laneTrace(`close requested ${name} while ${asked}`);
    if (name === "model") sampleModelThread("close");
    void exited.then(() => { laneTrace(`exited ${name} ${Math.round(performance.now() - askedAt)} ms after the request`); });
    if (name === "model") Atomics.store(lane.activity, CLOSE_FLAG, 1);
    try { worker.postMessage({ kind: "close" }); }
    catch (cause) { forceReason = new Error(`dashboard read lane shutdown delivery failed: ${name}`, { cause }); }
    if (forceReason === undefined && await exitsWithin(exited, LANE_LOADING_GRACE_MS)) return;
    if (forceReason === undefined && !readLaneActivity(lane.activity).startsWith(LOADING_ACTIVITY)) {
      if (await exitsWithin(exited, LANE_CLOSE_GRACE_MS - LANE_LOADING_GRACE_MS)) return;
      forceReason = new Error(`dashboard read lane exceeded its graceful shutdown deadline: ${name} (asked to close while ${asked}; at the deadline ${readLaneActivity(lane.activity)})`);
    }
  }
  if (forceReason !== undefined && name === "model") {
    laneTrace(`deadline ${name} at ${readLaneActivity(lane.activity)}`);
    await traceLaneDeadline();
  }
  if (!await exitsWithin(Promise.all([worker.terminate(), exited]), LANE_EXIT_PROOF_MS)) {
    throw new Error(`dashboard read lane exit unobserved: ${name}`, { cause: forceReason });
  }
  if (forceReason === undefined) return;
  process.emitWarning(forceReason.message);
  onForcedExit?.(forceReason);
}
