import type { MessagePort } from "node:worker_threads";
import { LaneDataSchema, laneGate, type LaneReply } from "../dashboard-read-protocol.js";
import { noteLaneActivity } from "../dashboard-read-lane-close.js";
import { admitReadLane, openReadLane } from "../read-lane-admission.js";
import { ModelRequestSchema } from "./model-protocol.js";
import { createModelReplica } from "./model-replica.js";

export function runModelLane(port: MessagePort, input: unknown): void {
  const { start, gate, activity } = LaneDataSchema.parse(input);
  if (gate.length !== laneGate.GATE_LENGTH || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-model-gate-invalid");
  const lane = admitReadLane(start);
  const { native, history } = openReadLane(lane, 250);
  const send = (reply: LaneReply) => port.postMessage(reply);
  const model = createModelReplica({ database: native, history, emit: frame => send({ kind: "model", frame }) });
  const reading = laneGate.readingAt(laneGate.laneIndex("model"));
  let work: NodeJS.Immediate | undefined, closed = false, waiting = false;
  const leave = () => { Atomics.store(gate, reading, 0); Atomics.notify(gate, reading); };
  function step() {
    work = undefined;
    if (closed) return;
    Atomics.store(gate, reading, 1);
    if (Atomics.load(gate, laneGate.GATE_FLAG) !== 0) {
      leave();
      const wait = Atomics.waitAsync(gate, laneGate.GATE_FLAG, 1);
      if (!wait.async) { schedule(); return; }
      waiting = true;
      void wait.value.then(() => { waiting = false; schedule(); });
      return;
    }
    noteLaneActivity(activity, "read model");
    try { if (lane.withProvedSource(model.step)) schedule(); }
    finally { leave(); noteLaneActivity(activity, "idle"); }
  }
  function schedule() { if (!closed && !waiting) work ??= setImmediate(step); }
  port.on("message", (message: unknown) => {
    if (typeof message === "object" && message !== null && "kind" in message && message.kind === "close") {
      closed = true;
      clearImmediate(work);
      native.close();
      port.close();
      noteLaneActivity(activity, "closed");
      return;
    }
    model.request(ModelRequestSchema.parse(message));
    schedule();
  });
  send({ kind: "ready" });
  schedule();
}
