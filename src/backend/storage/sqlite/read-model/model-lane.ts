import type { MessagePort } from "node:worker_threads";
import { z } from "zod";
import { LaneDataSchema, laneGate, RequestSchema, type LaneReply } from "../dashboard-read-protocol.js";
import { modelCloseRequested, noteLaneActivity } from "../dashboard-read-lane-close.js";
import { admitReadLane, openReadLane } from "../read-lane-admission.js";
import { ModelRequestSchema, type ModelFrame, type ModelRequest } from "./model-protocol.js";
import { createModelReplica, type NotificationView } from "./model-replica.js";
import { loadRunView, retainRunView } from "./run-views.js";
import { scheduleWarmup } from "./run-warmup.js";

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

function laneTurns(gate: Int32Array) {
  const reading = laneGate.readingAt(laneGate.laneIndex("model"));
  const leave = () => {
    Atomics.store(gate, reading, 0);
    Atomics.notify(gate, reading);
  };
  return { leave, enter() {
    Atomics.store(gate, reading, 1);
    if (Atomics.load(gate, laneGate.GATE_FLAG) === 0) return true;
    leave();
    return false;
  } };
}

const after = (ms: number, run: () => void) => {
  const timer = setTimeout(run, ms);
  return () => { clearTimeout(timer); };
};

async function openModelLane(port: MessagePort, input: unknown, notifications: NotificationView | undefined) {
  const factory = await loadRunView();
  const { start, gate, activity } = LaneDataSchema.parse(input);
  if (gate.length !== laneGate.GATE_LENGTH || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-model-gate-invalid");
  const lane = admitReadLane(start);
  const { native, history } = openReadLane(lane, 250);
  const send = (reply: LaneReply) => port.postMessage(reply);
  const outbox: ModelFrame[] = [];
  const runs = retainRunView(factory, { native, history, start: lane.start });
  const model = createModelReplica({ closing: () => modelCloseRequested(activity),
    activity: phase => noteLaneActivity(activity, `read model ${phase}`),
    runView: runs.view, database: native, history, notifications, emit: frame => { outbox.push(frame); } });
  const withProvedSource = lane.withProvedSource;
  const sendFrame = (frame: ModelFrame) => send({ kind: "model", frame });
  return { gate, activity, send, model, withProvedSource,
    advance: () => provedModelStep({ withProvedSource, step: model.step, outbox, send: sendFrame }),
    close: () => {
      runs.close();
      native.close();
      port.close();
      noteLaneActivity(activity, "closed");
    } };
}

export async function runModelLane(port: MessagePort, input: unknown, notifications?: NotificationView): Promise<void> {
  const { gate, activity, send, model, withProvedSource, advance, close } = await openModelLane(port, input, notifications);
  const turns = laneTurns(gate);
  const rest = () => {
    turns.leave();
    noteLaneActivity(activity, "idle");
  };
  let work: NodeJS.Immediate | undefined, closed = false, waiting = false;
  const warmup = scheduleWarmup({ after, stage: () => {
    if (closed || modelCloseRequested(activity)) return "done";
    if (!turns.enter()) return "later";
    try { return withProvedSource(model.warm); }
    finally { rest(); }
  } });
  function step() {
    work = undefined;
    if (closed || modelCloseRequested(activity)) return;
    if (!turns.enter()) {
      const wait = Atomics.waitAsync(gate, laneGate.GATE_FLAG, 1);
      if (!wait.async) { schedule(); return; }
      waiting = true;
      void wait.value.then(() => { waiting = false; schedule(); });
      return;
    }
    noteLaneActivity(activity, "read model");
    try {
      if (advance()) schedule();
      else warmup.idle();
    } finally { rest(); }
  }
  function schedule() {
    warmup.pause();
    if (!closed && !waiting) work ??= setImmediate(step);
  }
  port.on("message", (message: unknown) => {
    const request = parseModelLaneMessage(message);
    if (request.kind === "close") {
      closed = true;
      warmup.stop();
      clearImmediate(work);
      close();
      return;
    }
    model.request(request);
    warmup.requested(request);
    if (request.kind !== "model-touch") schedule();
  });
  send({ kind: "ready" });
  schedule();
}
