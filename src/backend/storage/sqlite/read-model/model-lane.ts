import type { MessagePort } from "node:worker_threads";
import { systemClock } from "../../../../rules/time/clock.js";
import { z } from "zod";
import { LaneDataSchema, laneGate, RequestSchema, type LaneReply } from "../dashboard-read-protocol.js";
import { noteLaneActivity } from "../dashboard-read-lane-close.js";
import { admitReadLane, openReadLane } from "../read-lane-admission.js";
import { ModelRequestSchema, type ModelFrame, type ModelRequest } from "./model-protocol.js";
import { createModelReplica, type NotificationView } from "./model-replica.js";

const ModelLaneMessageSchema = z.union([RequestSchema, ModelRequestSchema]);

export function parseModelLaneMessage(message: unknown): Readonly<{ kind: "close" }> | ModelRequest {
  const request = ModelLaneMessageSchema.parse(message);
  if (request.kind === "read" || request.kind === "cancel" || request.kind === "checkpoint") throw new Error("read-model-request-unexpected");
  return request;
}

export function provedModelStep(input: { readonly withProvedSource: <Result>(read: () => Result) => Result; readonly step: () => boolean;
  readonly outbox: ModelFrame[]; readonly send: (frame: ModelFrame) => void }): boolean {
  try {
    const more = input.withProvedSource(input.step);
    for (const frame of input.outbox) input.send(frame);
    return more;
  } finally { input.outbox.length = 0; }
}

export function runModelLane(port: MessagePort, input: unknown, notifications?: NotificationView): void {
  const { start, gate, activity } = LaneDataSchema.parse(input);
  if (gate.length !== laneGate.GATE_LENGTH || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-model-gate-invalid");
  const lane = admitReadLane(start);
  const { native, history } = openReadLane(lane, 250);
  const send = (reply: LaneReply) => port.postMessage(reply);
  const outbox: ModelFrame[] = [];
  let phaseStarted = systemClock.monotonicMs(), current = "", slowest = "", longest = 0;
  function record(phase: string) {
    const now = systemClock.monotonicMs();
    if (current && now - phaseStarted > longest) { longest = now - phaseStarted; slowest = current; }
    current = phase;
    phaseStarted = now;
    noteLaneActivity(activity, phase ? `read model ${phase}` : "idle");
  }
  const model = createModelReplica({ activity: record,
    database: native, history, notifications, emit: frame => { outbox.push(frame); } });
  const sendFrame = (frame: ModelFrame) => send({ kind: "model", frame });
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
    try { if (provedModelStep({ withProvedSource: lane.withProvedSource, step: model.step, outbox, send: sendFrame })) schedule(); }
    finally { leave(); record(""); }
  }
  function schedule() { if (!closed && !waiting) work ??= setImmediate(step); }
  port.on("message", (message: unknown) => {
    const request = parseModelLaneMessage(message);
    if (request.kind === "close") {
      process.emitWarning(`model-longest-phase ${slowest} elapsed ${Math.round(longest)} ms`);
      closed = true;
      clearImmediate(work);
      native.close();
      port.close();
      noteLaneActivity(activity, "closed");
      return;
    }
    model.request(request);
    if (request.kind !== "model-touch") schedule();
  });
  send({ kind: "ready" });
  schedule();
}
