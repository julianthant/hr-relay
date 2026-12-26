import { once } from "node:events";
import { resolve } from "node:path";
import { ownWorkerChild, startOwnedChild } from "./owned-child.js";
import { spawnWorkerProcess } from "../../../src/backend/app/composition/dashboard/worker-spawner.js";

export const profileId = "6b0e0c36-6a8b-4f6b-9a39-0b6d2b9a1e11";

export function jobRequest(root: string, mode: string) {
  return {
    command: process.execPath, cwd: process.cwd(), environment: process.env,
    args: ["--import", "tsx", resolve("tests/support/processes/windows-job.ts"), root, mode],
  };
}

export function ownJobs() {
  const stops: (() => Promise<void>)[] = [];
  function start(root: string, mode: string) {
    const request = jobRequest(root, mode);
    if (mode === "stalled") request.args.unshift("--require", resolve(root, "stall.cjs"));
    const worker = spawnWorkerProcess(request);
    const confirm = ownWorkerChild(worker.child);
    stops.push(async () => {
      worker.kill(undefined);
      await confirm();
      worker.reconcileExit?.();
    });
    return worker;
  }
  async function stop() {
    const results = await Promise.allSettled(stops.map(cleanup => cleanup()));
    const errors = results.filter(result => result.status === "rejected");
    if (errors.length) throw new AggregateError(errors.map((result): unknown => result.reason), "job cleanup failed");
  }
  return { start, stop, add: (cleanup: () => Promise<void>) => stops.push(cleanup) };
}

export async function workerReply(child: ReturnType<typeof spawnWorkerProcess>["child"]) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
  try {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("worker already exited");
    const [message]: unknown[] = await Promise.race([
      once(child, "message", { signal }),
      once(child, "exit", { signal }).then(() => { throw new Error("worker exited before reply"); }),
    ]);
    return message;
  } finally {
    controller.abort();
  }
}

export function startJobFixture(root?: string, mode = "backend") {
  return startOwnedChild({
    command: process.execPath,
    args: root === undefined ? ["-e", "setTimeout(() => process.exit(1), 90000)"] : jobRequest(root, mode).args,
    stdio: root === undefined ? "pipe" : "ipc",
    readyMs: 16_000,
    stopMs: 100,
    async ready(child, signal) {
      if (root !== undefined) await once(child, "message", { signal });
    },
  });
}
