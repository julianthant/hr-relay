import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";

const Reply = z.strictObject({ status: z.int(), stdout: z.string() });
const hosts = new AsyncLocalStorage<QueryHost>();
const activity = channel("relay.windows.process-query");

function queryFailure(code: "ETIMEDOUT" | "ESPAWN") {
  return { signal: null, stderr: "", status: null, stdout: "", error: Object.assign(new Error("windows-query-failed"), { code }) };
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
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(backendEntry(new URL("./windows-query-worker.js", import.meta.url)), {
    name: "relay-windows-census", workerData: ready, execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
  });
  let failure: unknown;
  worker.once("error", error => { failure = error; });
  const closed = new Promise<Error | undefined>(resolve => {
    worker.once("exit", code => {
      resolve(failure !== undefined || code !== 0 ? new Error("windows-query-host-failed", { cause: failure }) : undefined);
    });
  });
  return { worker, closed, ready };
}

class QueryHost {
  private host?: ReturnType<typeof startHost>;
  private compiled = false;
  private stopped = false;

  query(root: string, volume: string) {
    if (this.stopped) throw new Error("windows-query-host-closed");
    if (!this.host) {
      this.stopped = true;
      this.host = startHost();
      const { ready } = this.host;
      if (Atomics.wait(ready, 0, 0, 10_000) === "timed-out") return queryFailure("ETIMEDOUT");
      const status = Atomics.load(ready, 0);
      if (status === 55) return { signal: null, stderr: "", status, stdout: "", error: undefined };
      if (status !== 1) return queryFailure("ESPAWN");
      this.compiled = true;
      this.stopped = false;
      activity.publish("compiled");
    }
    const { worker } = this.host;
    const { port1, port2 } = new MessageChannel();
    const ready = new Int32Array(new SharedArrayBuffer(4));
    try {
      worker.postMessage({ root, volume, ready, port: port2 }, [port2]);
      if (Atomics.wait(ready, 0, 0, 10_000) === "timed-out") {
        this.stopped = true;
        worker.postMessage("abort");
        return queryFailure("ETIMEDOUT");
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
    if (!this.host) return;
    const { worker, closed } = this.host;
    worker.postMessage(this.compiled ? "close" : "abort");
    const error = await bounded(closed, new Error("windows-query-host-failed")).catch((failure: unknown) => {
      void worker.terminate();
      throw failure;
    });
    if (error && this.compiled) throw error;
  }
}

export function currentWindowsQueryHost() {
  return hosts.getStore();
}

export async function withWindowsQueryHost<T>(work: () => Promise<T>) {
  await using host = new QueryHost();
  return await hosts.run(host, work);
}
