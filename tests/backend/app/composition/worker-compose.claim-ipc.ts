import { WorkerLogMessageSchema, type WorkerLogMessage } from "../../../../src/backend/runtime/workers/worker-messages.js";
import type { LogAppendResult } from "../../../../src/backend/storage/events/log-mutations.js";
import { EventEmitter } from "node:events";

export function fixtureWorkerIpc(result: (request: WorkerLogMessage) => LogAppendResult = () => "inserted") {
  const ipc = { send: Object.getOwnPropertyDescriptor(process, "send"), connected: Object.getOwnPropertyDescriptor(process, "connected"),
    disconnect: Object.getOwnPropertyDescriptor(process, "disconnect"), on: Object.getOwnPropertyDescriptor(process, "on"),
    off: Object.getOwnPropertyDescriptor(process, "off") };
  const fixture = new EventEmitter();
  const originalSend = process.send?.bind(process), on = process.on.bind(process), off = process.off.bind(process);
  for (const [method, original] of [["on", on], ["off", off]] as const) {
    Object.defineProperty(process, method, { configurable: true, value: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "message") fixture[method](event, listener); else original(event, listener);
      return process;
    } });
  }
  const deliver = (message: unknown) => queueMicrotask(() => fixture.emit("message", message, undefined));
  Object.defineProperty(process, "send", { configurable: true, writable: true,
    value: (message: unknown, ...rest: unknown[]) => {
      if (!(typeof message === "object" && message !== null && "kind" in message && typeof message.kind === "string" && message.kind.startsWith("worker-"))) {
        return originalSend !== undefined && Boolean(Reflect.apply(originalSend, process, [message, ...rest]));
      }
      const callback = rest.at(-1);
      if (typeof callback === "function") Reflect.apply(callback, undefined, [null]);
      const log = WorkerLogMessageSchema.safeParse(message).data;
      if (log?.kind === "worker-log-append") {
        const outcome = result(log);
        deliver({ kind: "worker-log-ack", throughSeq: log.seq,
          rows: [{ sequence: log.seq, eventId: log.record.eventId, result: outcome }] });
      } else if (log?.kind === "worker-log-flush") {
        result(log);
        deliver({ kind: "worker-log-flushed", requestId: log.requestId, throughSeq: log.throughSeq });
      } else if (message.kind === "worker-ready") {
        deliver({ kind: "worker-log-enabled" });
      }
      return true;
    } });
  Object.defineProperty(process, "connected", { configurable: true, get: () => true });
  Object.defineProperty(process, "disconnect", { configurable: true, writable: true, value: () => undefined });
  return {
    listeners: () => fixture.listenerCount("message"),
    close() {
      for (const [key, descriptor] of Object.entries(ipc)) {
        if (descriptor === undefined) Reflect.deleteProperty(process, key); else Object.defineProperty(process, key, descriptor);
      }
    },
  };
}
