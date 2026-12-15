import { randomUUID } from "node:crypto";
import { ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import { WorkerLogChannelError, logAppendError, type DebugTimelineAppend, type LogAppendSuccess, type LogMutation } from "../../storage/events/log-mutations.js";
import { WorkerLogAckSchema, WorkerParentMessageSchema, type WorkerActivity, type WorkerChildBrowserObservation, type WorkerChildMessage, type WorkerLogAck, type WorkerLogMessage,
  type WorkerControlRequest, type WorkerParentMessage, type WorkerReplyOutcome, type WorkerStopReason } from "./worker-messages.js";
import { WorkerIpcProtocolError } from "./worker-ipc-router.js";

export interface WorkerChildControlHandlers {
  refreshBrowser(browserSessionId: string): Promise<JsonValue>;
  reopenBrowser(browserSessionId: string): Promise<JsonValue>;
  checkParkedWrite(command: JsonValue): Promise<JsonValue>;
  closeForRemoval(): Promise<JsonValue>;
  pause(): JsonValue;
  resume(): JsonValue;
}

const refused = (code: ErrorCatalogCode): WorkerReplyOutcome => ({ state: "refused", code, message: code });
const catalogCodeOf = (error: unknown): ErrorCatalogCode | undefined =>
  error instanceof Error && "code" in error ? ErrorCatalogCodeSchema.safeParse(error.code).data : undefined;
type Append = Extract<WorkerLogMessage, { kind: "worker-log-append" }>;
function logQueue(onFailure?: (error: WorkerLogChannelError) => void) {
  const retained = new Map<number, { message: Append; required: boolean; receipt?: ReturnType<typeof Promise.withResolvers<LogAppendSuccess>> }>();
  const barriers = new Map<string, { throughSeq: number; finish(error?: Error): void }>();
  let tail = 0, acknowledged = 0, send: ((message: WorkerLogMessage) => void) | undefined;
  const unsent: WorkerLogMessage[] = [];
  const sendOrQueue = (message: WorkerLogMessage) => { if (send === undefined) unsent.push(message); else send(message); };
  let failure: WorkerLogChannelError | undefined;
  const fail = (error: unknown) => {
    if (failure !== undefined) return;
    failure = error instanceof WorkerLogChannelError ? error : new WorkerLogChannelError(error);
    onFailure?.(failure);
    for (const entry of retained.values()) entry.receipt?.reject(failure);
    for (const barrier of barriers.values()) barrier.finish(failure);
    barriers.clear();
  };
  const append = (record: Append["record"], required: boolean, receipt?: ReturnType<typeof Promise.withResolvers<LogAppendSuccess>>): void => {
    if (failure !== undefined) throw failure;
    const seq = ++tail;
    const message: Append = { kind: "worker-log-append", seq, record };
    retained.set(seq, { message, required, ...(receipt === undefined ? {} : { receipt }) });
    sendOrQueue(message);
  };
  const appendDebug = async (record: DebugTimelineAppend, required = false): Promise<LogAppendSuccess> => {
    const receipt = Promise.withResolvers<LogAppendSuccess>();
    append(record, required, receipt);
    return receipt.promise;
  };
  const attach = (deliver: (message: WorkerLogMessage) => void) => {
    if (send !== undefined) throw new Error("worker-log-channel-already-attached");
    send = deliver;
    for (const message of unsent.splice(0)) send(message);
  };
  return { retained, barriers, sendOrQueue, fail, append, appendDebug, attach,
    get failure() { return failure; }, get tail() { return tail; },
    get acknowledged() { return acknowledged; }, set acknowledged(value: number) { acknowledged = value; } };
}

function flushLogs(queue: ReturnType<typeof logQueue>, final = false): Promise<void> {
  const { failure, tail, acknowledged, fail, barriers, sendOrQueue } = queue;
  if (failure !== undefined) return Promise.reject(failure);
  if (tail === acknowledged && !final) return Promise.resolve();
  const requestId = randomUUID(), throughSeq = tail;
  const barrier = Promise.withResolvers<void>();
  const timer = setTimeout(() => fail(new Error("worker-log-flush-deadline")), 5000);
  barriers.set(requestId, { throughSeq, finish(error) {
    clearTimeout(timer);
    if (error === undefined) barrier.resolve();
    else barrier.reject(error);
  } });
  sendOrQueue({ kind: "worker-log-flush", requestId, throughSeq, ...(final ? { final: true } : {}) });
  return barrier.promise;
}

function acceptAppendAck(queue: ReturnType<typeof logQueue>, reply: Extract<WorkerLogAck, { kind: "worker-log-ack" }>) {
  const { tail, acknowledged, retained, fail } = queue;
  if (reply.throughSeq > tail || reply.rows.length !== reply.throughSeq - acknowledged
    || reply.rows.some(({ sequence, eventId }, index) =>
      sequence !== acknowledged + index + 1 || retained.get(sequence)?.message.record.eventId !== eventId)) {
    throw new Error("worker-log-acknowledgment-invalid");
  }
  for (const { sequence, result } of reply.rows) {
    const row = retained.get(sequence);
    retained.delete(sequence);
    if (result === "inserted" || result === "existing") row?.receipt?.resolve(result);
    else {
      const error = logAppendError(result);
      row?.receipt?.reject(error);
      if (row?.required) fail(error);
    }
  }
  queue.acknowledged = reply.throughSeq;
}

export function createWorkerLogChannel(onFailure?: (error: WorkerLogChannelError) => void) {
  const queue = logQueue(onFailure);
  const { append, appendDebug, attach, fail, barriers } = queue;
  return {
    publish: (mutation: LogMutation): void => {
      if (mutation.kind !== "append") throw new Error("worker-log-mutation-not-append");
      append(mutation.record, true);
    },
    appendDebug: (record: DebugTimelineAppend) => appendDebug(record),
    appendRuntimeDebug: (record: DebugTimelineAppend) => appendDebug(record, record.payload.event.pinned === true),
    attach,
    receive(input: unknown): void {
      const reply = WorkerLogAckSchema.parse(input);
      if (reply.kind === "worker-log-ack") {
        acceptAppendAck(queue, reply);
        return;
      }
      const barrier = barriers.get(reply.requestId);
      if (barrier?.throughSeq !== reply.throughSeq || queue.acknowledged < reply.throughSeq) {
        throw new Error("worker-log-flush-acknowledgment-invalid");
      }
      barriers.delete(reply.requestId);
      barrier.finish();
    },
    flush: () => flushLogs(queue),
    drain: () => flushLogs(queue, true),
    fail,
  };
}

type ChannelInput = Parameters<typeof createWorkerChildChannel>[0];
type RequestMessage = Extract<WorkerParentMessage, { request: WorkerControlRequest }>;
const outcomeOf = (error: unknown): WorkerReplyOutcome => refused(catalogCodeOf(error) ?? "INTERNAL_FAILURE");
async function runControl(input: ChannelInput, request: WorkerControlRequest): Promise<JsonValue> {
  switch (request.type) {
    case "refresh-browser": return await input.handlers.refreshBrowser(request.browserSessionId);
    case "reopen-browser": return await input.handlers.reopenBrowser(request.browserSessionId);
    case "check-parked-write": return await input.handlers.checkParkedWrite(request.command);
    case "close-for-removal": return await input.handlers.closeForRemoval();
  }
}

function controlTurn(input: ChannelInput, wake: () => void) {
  let turn: "free" | "run" | "control" | Readonly<{ removalReply: Extract<WorkerReplyOutcome, { state: "done" }> }> = "free";
  const control = (message: RequestMessage, reply: (outcome: WorkerReplyOutcome) => void) => {
    if (input.clock.nowMs() >= Date.parse(message.sentAt) + message.deadlineMs) { reply(refused("WORKER_REQUEST_EXPIRED")); return; }
    if (typeof turn === "object" && message.request.type === "close-for-removal") { reply(turn.removalReply); return; }
    if (turn !== "free") { reply(refused("WORKER_BUSY")); return; }
    turn = "control";
    const settle = (outcome: WorkerReplyOutcome): void => {
      try { reply(outcome); }
      finally {
        turn = message.request.type === "close-for-removal" && outcome.state === "done" ? { removalReply: outcome } : "free";
        wake();
      }
    };
    void runControl(input, message.request).then(result => settle({ state: "done", result }), error => settle(outcomeOf(error)));
  };
  return { control,
    shouldWakeOnStop: (reason: WorkerStopReason) =>
      reason === "idle" || typeof turn === "object" || (reason === "shutdown" && turn !== "control"),
    beginRun: (): boolean => {
      if (turn !== "free") return false;
      turn = "run";
      return true;
    },
    endRun: (): void => { if (turn === "run") turn = "free"; },
  };
}

function parseMessage(raw: unknown) {
  const parsed = WorkerParentMessageSchema.safeParse(raw);
  if (!parsed.success) throw new WorkerIpcProtocolError(typeof raw === "object" && raw !== null && "kind" in raw ? String(raw.kind) : "invalid");
  return parsed.data;
}

export function createWorkerChildChannel(input: Readonly<{
  send(message: WorkerChildMessage): void;
  clock: Clock;
  handlers: WorkerChildControlHandlers;
  onStop(reason: WorkerStopReason): void;
}>) {
  let lastRequestSequence = 0;
  let workAvailable = new AbortController();
  const turns = controlTurn(input, () => workAvailable.abort());
  return Object.freeze({
    receive(raw: unknown): void {
      const message = parseMessage(raw);
      if (message.kind === "worker-stop") {
        input.onStop(message.reason);
        if (turns.shouldWakeOnStop(message.reason)) workAvailable.abort();
        return;
      }
      if (message.kind === "worker-work-available") { workAvailable.abort(); return; }
      const reply = (outcome: WorkerReplyOutcome): void => { input.send({ kind: "worker-reply", requestId: message.requestId, outcome }); };
      if (message.sequence <= lastRequestSequence) { reply(refused("WORKER_IPC_PROTOCOL_INVALID")); return; }
      lastRequestSequence = message.sequence;
      if (message.kind === "worker-pause" || message.kind === "worker-resume") {
        let outcome: WorkerReplyOutcome;
        try { outcome = { state: "done", result: message.kind === "worker-pause" ? input.handlers.pause() : input.handlers.resume() }; }
        catch (error) { outcome = outcomeOf(error); }
        reply(outcome);
        if (message.kind === "worker-resume" && outcome.state === "done") workAvailable.abort();
        return;
      }
      turns.control(message, reply);
    },
    watchForWork(): AbortSignal {
      if (workAvailable.signal.aborted) workAvailable = new AbortController();
      return workAvailable.signal;
    },
    beginRun: turns.beginRun,
    endRun: turns.endRun,
    ready(fact: Omit<Extract<WorkerChildMessage, { kind: "worker-ready" }>, "kind">): void { input.send({ kind: "worker-ready", ...fact }); },
    activity(activity: WorkerActivity): void { input.send({ kind: "worker-activity", activity }); },
    browser(observation: WorkerChildBrowserObservation): void { input.send({ kind: "worker-browser", observation }); },
    failed(error: unknown): void { const code = catalogCodeOf(error); if (code !== undefined) input.send({ kind: "worker-failed", code }); },
  });
}

export type WorkerChildChannel = ReturnType<typeof createWorkerChildChannel>;
