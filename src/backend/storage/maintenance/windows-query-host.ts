import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";

const Reply = z.strictObject({ status: z.int(), stdout: z.string(), compiled: z.boolean() });
const hosts = new AsyncLocalStorage<QueryHost>();
const activity = channel("relay.windows.process-query");

function startHost() {
  const worker = new Worker(backendEntry(new URL("./windows-query-worker.js", import.meta.url)), {
    name: "relay-windows-census", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
  });
  let failure: unknown;
  worker.once("error", error => { failure = error; });
  const closed = new Promise<Error | undefined>(resolve => {
    worker.once("exit", code => resolve(failure !== undefined || code !== 0 ? new Error("windows-query-host-failed", { cause: failure }) : undefined));
  });
  return { worker, closed };
}

class QueryHost {
  private host?: ReturnType<typeof startHost>;
  private stopped = false;

  query(root: string, volume: string) {
    if (this.stopped) throw new Error("windows-query-host-closed");
    const { worker } = this.host ??= startHost();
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
      activity.publish(reply.compiled ? "compiled" : "reused");
      if (reply.status !== 0) this.stopped = true;
      return { ...reply, signal: null, stderr: "", error: undefined };
    } finally {
      port1.close();
    }
  }

  async [Symbol.asyncDispose]() {
    this.stopped = true;
    if (!this.host) return;
    this.host.worker.postMessage("close");
    const error = await this.host.closed;
    if (error) throw error;
  }
}

export function currentWindowsQueryHost() {
  return hosts.getStore();
}

export async function withWindowsQueryHost<T>(work: () => Promise<T>) {
  await using host = new QueryHost();
  return await hosts.run(host, work);
}
