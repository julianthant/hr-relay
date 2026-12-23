import type { MessagePort } from "node:worker_threads";
import { z } from "zod";
import { LaneDataSchema, laneGate, RequestSchema, type LaneReply } from "../dashboard-read-protocol.js";
import { modelCloseRequested, noteLaneActivity } from "../dashboard-read-lane-close.js";
import { admitReadLane, openReadLane } from "../read-lane-admission.js";
import { ModelRequestSchema, type ModelFrame, type ModelRequest } from "./model-protocol.js";
import { createModelReplica } from "./model-replica.js";
import type { NotificationView, QueueView } from "./model-views.js";
import { retainRunView } from "./run-views.js";

const ModelLaneMessageSchema = z.union([RequestSchema, ModelRequestSchema, z.strictObject({ kind: z.literal("model-warm") })]);

export function parseModelLaneMessage(message: unknown): Readonly<{ kind: "close" }> | Readonly<{ kind: "model-warm" }> | ModelRequest {
  const request = ModelLaneMessageSchema.parse(message);
  if (request.kind === "read" || request.kind === "cancel" || request.kind === "checkpoint") throw new Error("read-model-request-unexpected");
  return request;
}

function takeModelRequest(request: ModelRequest | Readonly<{ kind: "model-warm" }>, lane: {
  renderer: ReturnType<typeof retainRunView>;
  queue: ReturnType<typeof deferredQueue>;
  model: ReturnType<typeof createModelReplica>;
  schedule: () => void;
}) {
  if (request.kind === "model-warm") {
    lane.renderer.warm();
    return;
  }
  lane.queue.open(request);
  lane.model.request(request);
  if (request.kind !== "model-touch") lane.schedule();
}

export function provedModelStep(input: { readonly withProvedSource: <Result>(read: () => Result) => Result; readonly step: () => boolean;
  readonly outbox: ModelFrame[]; readonly send: (frame: ModelFrame) => void }): boolean {
  try {
    const more = input.withProvedSource(input.step);
    for (const frame of input.outbox) input.send(frame);
    return more;
  } finally { input.outbox.length = 0; }
}

export type QueueViewFactory = (history: Parameters<typeof createModelReplica>[0]["history"], stateRoot: string) => QueueView;

function deferredQueue(load: (() => Promise<QueueViewFactory>) | undefined, history: Parameters<QueueViewFactory>[0], root: string, schedule: () => void) {
  let render: QueueView | undefined;
  let loading = false;
  function open(request: ModelRequest) {
    if (request.kind !== "model-open" || !request.key.startsWith("queue-day:") || load === undefined || loading || render !== undefined) return;
    loading = true;
    void load().then(factory => factory(history, root)).then(view => {
      render = view;
    }, (cause: unknown) => {
      render = () => { throw new Error("dashboard-queue-view-load-failed", { cause }); };
    }).finally(() => {
      loading = false;
      schedule();
    });
  }
  const view: QueueView = input => {
    if (render === undefined) throw new Error("dashboard-queue-view-unregistered");
    return render(input);
  };
  return { open, view, loading: () => loading };
}

export async function runModelLane(port: MessagePort, input: unknown, notifications?: NotificationView, loadQueue?: () => Promise<QueueViewFactory>): Promise<void> {
  const { start, gate, activity } = LaneDataSchema.parse(input);
  if (gate.length !== laneGate.GATE_LENGTH || !(gate.buffer instanceof SharedArrayBuffer)) throw new Error("read-model-gate-invalid");
  const lane = admitReadLane(start);
  const { native, history } = openReadLane(lane, 250);
  const outbox: ModelFrame[] = [];
  const runs = retainRunView({ native, history, start: lane.start }, schedule);
  const queue = deferredQueue(loadQueue, history, lane.start.stateRoot, schedule);
  const model = createModelReplica({ closing: () => modelCloseRequested(activity),
    activity: phase => noteLaneActivity(activity, `read model ${phase}`), runView: runs.view, database: native, history, notifications,
    queueView: queue.view, emit: frame => { outbox.push(frame); } });
  const sendFrame = (frame: ModelFrame) => port.postMessage({ kind: "model", frame } satisfies LaneReply);
  const reading = laneGate.readingAt(laneGate.laneIndex("model"));
  let work: NodeJS.Immediate | undefined, closed = false, waiting = false;
  const leave = () => { Atomics.store(gate, reading, 0); Atomics.notify(gate, reading); };
  function step() {
    work = undefined;
    if (closed || queue.loading() || modelCloseRequested(activity)) return;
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
    finally { leave(); noteLaneActivity(activity, "idle"); }
  }
  function schedule() { if (!closed && !waiting) work ??= setImmediate(step); }
  port.on("message", (message: unknown) => {
    const request = parseModelLaneMessage(message);
    if (request.kind === "close") {
      closed = true;
      clearImmediate(work);
      runs.close();
      native.close();
      port.close();
      noteLaneActivity(activity, "closed");
      return;
    }
    takeModelRequest(request, { renderer: runs, queue, model, schedule });
  });
  port.postMessage({ kind: "ready" } satisfies LaneReply);
  schedule();
}
