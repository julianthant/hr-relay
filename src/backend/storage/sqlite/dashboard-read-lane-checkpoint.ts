import type { DatabaseSync } from "node:sqlite";
import { systemClock } from "../../../rules/time/clock.js";
import { CheckpointRowSchema, laneGate, type LaneReply } from "./dashboard-read-protocol.js";
import type { admitReadLane } from "./read-lane-admission.js";

const { GATE_FLAG } = laneGate;

export function runCheckpoint(lane: ReturnType<typeof admitReadLane>, checkpoint: DatabaseSync | undefined, gate: Int32Array, id: number): LaneReply {
  const startedAtMs = systemClock.nowMs();
  try {
    if (checkpoint === undefined) throw new Error("read-lane-checkpoint-unowned");
    lane.assertSource();
    const row = CheckpointRowSchema.parse(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get());
    return { kind: "checkpoint", id, ...row, startedAtMs, finishedAtMs: systemClock.nowMs() };
  } catch (error) {
    return { kind: "checkpoint-failed", id, message: error instanceof Error ? error.message : "read-lane-checkpoint-failed" };
  } finally {
    Atomics.store(gate, GATE_FLAG, 0);
    Atomics.notify(gate, GATE_FLAG);
  }
}
