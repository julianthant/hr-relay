import { channel } from "node:diagnostics_channel";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { z } from "zod";
import { machineMonotonicMs } from "../../../rules/time/clock.js";
import { windowsJobEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { withWindowsProcessQuery } from "./process-closure.js";

const Reply = z.strictObject({ status: z.int(), stdout: z.string() });
const activity = channel("relay.windows.process-query");

function queryFailure(code: "ETIMEDOUT" | "ESPAWN") {
  return { signal: null, stderr: "", status: null, stdout: "", error: Object.assign(new Error("windows-query-failed"), { code }) };
}

export class WindowsQueryCloseError extends Error {
  constructor(cause?: unknown) {
    super("windows-query-host-failed", { cause });
  }
}

async function boundedClose(worker: Worker, closed: Promise<Error | undefined>, compiled: boolean) {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error("windows-query-close-timeout")), 10_000);
  try {
    worker.postMessage(compiled ? "close" : "abort");
    return await Promise.race([closed, deadline.promise]);
  } catch (error) {
    void worker.terminate();
    return new WindowsQueryCloseError(error);
  } finally {
    clearTimeout(timer);
  }
}

function startHost() {
  const ready = new Int32Array(new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(ready, 5, Math.floor(machineMonotonicMs()));
  const worker = new Worker(backendEntry(new URL("./windows-query-worker.js", import.meta.url)), {
    name: "relay-windows-census", workerData: ready, execArgv: workerExecArgv(), env: windowsJobEnvironment(),
  });
  let failure: unknown;
  worker.once("error", error => { failure = error; });
  const closed = new Promise<Error | undefined>(resolve => {
    worker.once("exit", code => {
      resolve(failure !== undefined || code !== 0 ? new WindowsQueryCloseError(failure) : undefined);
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
      const wait = Atomics.wait(ready, 0, 0, 10_000);
      const times = [1, 2, 3, 4].map(index => Atomics.load(ready, index) || "-");
      channel("relay.windows.reader-startup").publish(times.join(","));
      if (wait === "timed-out") {
        activity.publish(Atomics.load(ready, 1) === 0 ? "worker-timeout" : "compile-timeout");
        return queryFailure("ETIMEDOUT");
      }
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
        activity.publish("query-timeout");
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
    const error = await boundedClose(worker, closed, this.compiled);
    if (error && this.compiled) throw error;
  }
}

export async function withWindowsQueryHost<T>(work: () => Promise<T>) {
  await using host = new QueryHost();
  return await withWindowsProcessQuery((root, volume) => host.query(root, volume), work);
}
