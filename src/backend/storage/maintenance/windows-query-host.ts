import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";

const Reply = z.strictObject({ status: z.int(), stdout: z.string() });
const hosts = new AsyncLocalStorage<QueryHost>();
const activity = channel("relay.windows.process-query");

export class WindowsQueryStartupError extends Error {
  constructor(readonly stage: "55" | "spawn" | "timeout") {
    super("windows-root-unproved");
  }
}

async function bounded<T>(operation: Promise<T>, failure: Error) {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(failure), 10_000);
  try {
    return await Promise.race([operation, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function startHost() {
  const worker = new Worker(backendEntry(new URL("./windows-query-worker.js", import.meta.url)), {
    name: "relay-windows-census", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
  });
  const ready = Promise.withResolvers<void>();
  let compiled = false;
  worker.once("message", (message: unknown) => {
    if (message !== "compiled") return ready.reject(new WindowsQueryStartupError("spawn"));
    compiled = true;
    ready.resolve();
  });
  let failure: unknown;
  worker.once("error", error => { failure = error; });
  const closed = new Promise<Error | undefined>(resolve => {
    worker.once("exit", code => {
      if (!compiled) ready.reject(new WindowsQueryStartupError(code === 55 ? "55" : "spawn"));
      resolve(compiled && (failure !== undefined || code !== 0) ? new Error("windows-query-host-failed", { cause: failure }) : undefined);
    });
  });
  return { worker, closed, ready: ready.promise };
}

class QueryHost {
  private readonly host = startHost();
  private stopped = false;

  async start() {
    await bounded(this.host.ready, new WindowsQueryStartupError("timeout"));
    activity.publish("compiled");
  }

  query(root: string, volume: string) {
    if (this.stopped) throw new Error("windows-query-host-closed");
    const { worker } = this.host;
    const { port1, port2 } = new MessageChannel();
    const ready = new Int32Array(new SharedArrayBuffer(4));
    try {
      worker.postMessage({ root, volume, ready, port: port2 }, [port2]);
      if (Atomics.wait(ready, 0, 0, 10_000) === "timed-out") {
        this.stopped = true;
        worker.postMessage("abort");
        return { signal: null, stderr: "", status: null, stdout: "", error: Object.assign(new Error("windows-query-timeout"), { code: "ETIMEDOUT" }) };
      }
      const reply = Reply.parse(receiveMessageOnPort(port1)?.message);
      activity.publish("query");
      if (reply.status !== 0) this.stopped = true;
      return { ...reply, signal: null, stderr: "", error: undefined };
    } finally {
      port1.close();
    }
  }

  async [Symbol.asyncDispose]() {
    this.stopped = true;
    const { worker, closed } = this.host;
    worker.postMessage("close");
    const error = await bounded(closed, new Error("windows-query-host-failed")).catch((failure: unknown) => {
      void worker.terminate();
      throw failure;
    });
    if (error) throw error;
  }
}

export function currentWindowsQueryHost() {
  return hosts.getStore();
}

export async function withWindowsQueryHost<T>(work: () => Promise<T>) {
  await using host = new QueryHost();
  await host.start();
  return await hosts.run(host, work);
}
