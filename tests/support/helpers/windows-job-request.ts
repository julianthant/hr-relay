import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isNativeKoffi } from "../../../src/backend/app/host/native-koffi.js";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { z } from "zod";
import { ownWorkerChild, startOwnedChild } from "./owned-child.js";
import { spawnWorkerProcess } from "../../../src/backend/app/composition/dashboard/worker-spawner.js";

export const profileId = "6b0e0c36-6a8b-4f6b-9a39-0b6d2b9a1e11";

const fixture = {
  prefixArgs: ["--import", "tsx", join(process.cwd(), "tests", "support", "processes", "windows-job.ts")],
};

export function jobRequest(root: string, mode: string) {
  return {
    command: process.execPath, cwd: process.cwd(), environment: process.env,
    args: [...fixture.prefixArgs, root, mode],
  };
}

export function ownJobs() {
  const stops: (() => Promise<void>)[] = [];
  const containment: (() => Promise<void>)[] = [];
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
    assert.ok("wasForced" in worker);
    return worker;
  }
  async function stop() {
    const results = await Promise.allSettled(stops.map(cleanup => cleanup()));
    results.push(...await Promise.allSettled(containment.map(cleanup => cleanup())));
    const errors = results.filter(result => result.status === "rejected");
    if (errors.length) throw new AggregateError(errors.map((result): unknown => result.reason), "job cleanup failed");
  }
  return { start, stop, contain: (cleanup: () => Promise<void>) => containment.push(cleanup), add: (cleanup: () => Promise<void>) => stops.push(cleanup) };
}

export async function workerReply(child: ReturnType<typeof spawnWorkerProcess>["child"]) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
  try {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("worker already exited");
    const reply: unknown = await Promise.race([
      once(child, "message", { signal }),
      once(child, "exit", { signal }).then(() => { throw new Error("worker exited before reply"); }),
    ]);
    return z.tuple([z.enum(["ready", "blocked"]), z.undefined().optional()]).parse(reply)[0];
  } finally {
    controller.abort();
  }
}

export function startJobFixture(root?: string, mode = "backend", jobs?: ReturnType<typeof ownJobs>) {
  return startOwnedChild({
    command: process.execPath,
    args: root === undefined ? ["-e", "setTimeout(() => process.exit(1), 90000)"] : jobRequest(root, mode).args,
    stdio: root === undefined ? "pipe" : "ipc",
    readyMs: 16_000,
    stopMs: 100,
    async ready(child, signal) {
      if (root === undefined) return;
      assert.ok(jobs);
      containFixture(child.pid, jobs);
      child.send("begin");
      await once(child, "message", { signal });
    },
  });
}

export function containFixture(pid: number | undefined, jobs: ReturnType<typeof ownJobs>) {
  assert.ok(pid);
  const native: unknown = createRequire(import.meta.url)("koffi");
  assert.ok(isNativeKoffi(native));
  const kernel = native.load("kernel32.dll");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const terminate = kernel.func("int __stdcall TerminateJobObject(void *, uint32)");
  const job: unknown = kernel.func("void * __stdcall CreateJobObjectW(void *, str16)")(null, null);
  assert.ok(job);
  jobs.contain(async () => {
    try {
      assert.ok(terminate(job, 1));
    } finally {
      assert.ok(close(job));
    }
  });
  const child: unknown = kernel.func("void * __stdcall OpenProcess(uint32, int, uint32)")(0x0101, 0, pid);
  assert.ok(child);
  try {
    assert.ok(kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)")(job, child));
  } finally {
    assert.ok(close(child));
  }
  const query = kernel.func("int __stdcall QueryInformationJobObject(void *, int, void *, uint32, void *)");
  return function memberIds() {
    const basicProcessIdList = Buffer.alloc(1024);
    assert.ok(query(job, 3, basicProcessIdList, basicProcessIdList.length, null));
    const listed = basicProcessIdList.readUInt32LE(4);
    assert.equal(listed, basicProcessIdList.readUInt32LE(0));
    return Array.from({ length: listed }, (_, index) => Number(basicProcessIdList.readBigUInt64LE(8 + index * 8)));
  };
}
