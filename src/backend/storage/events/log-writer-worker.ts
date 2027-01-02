import { Worker, type WorkerOptions } from "node:worker_threads";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../app/host/backend-entry.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { LogWriterReplySchema, type LogWriterRequest } from "./log-mutations.js";
const EXIT_PROOF_MS = 5_000;
const REPLY_DEADLINE_MS = 30_000;
const ThreadReplySchema = LogWriterReplySchema.or(z.strictObject({ kind: z.literal("reconciling") }))
  .or(z.strictObject({ kind: z.literal("prune-deferred") }));

export interface LogWriterOptions {
  statePath: string;
  root: string;
  onFault(error: Error): void;
  maxWaitMs?: number;
  createWorker?: (entry: URL, options: WorkerOptions) => Worker;
}

export function writerDeadline(phase: "startup" | "commit" | "shutdown" | "state-version", fail: (error: Error) => void, maxWaitMs = 0) {
  const expire = () => fail(new Error(`log-writer-${phase}-timeout`));
  let turn: ReturnType<typeof setImmediate> | undefined;
  const timer = setTimeout(() => { turn = setImmediate(expire); }, REPLY_DEADLINE_MS + (phase === "commit" ? maxWaitMs : 0));
  return () => {
    clearTimeout(timer);
    clearImmediate(turn);
  };
}

export function createLogWriterThread(input: LogWriterOptions, maxWaitMs: number, through: number, startup: boolean): Worker {
  const { createWorker } = input;
  const entry = backendEntry(new URL("./log-writer-thread.js", import.meta.url));
  const options = { name: "relay-log-writer", execArgv: workerExecArgv(), env: workerBootstrapEnvironment(),
    resourceLimits: { maxYoungGenerationSizeMb: 24 }, workerData: { statePath: input.statePath, root: input.root, maxWaitMs, through, startup } };
  return createWorker === undefined ? new Worker(entry, options) : createWorker(entry, options);
}

export async function proveExit(exited: Promise<void>, worker: Worker, failure: Error): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(retainAuthoritySourceClosure([failure], { nativeResource: worker }));
  }, EXIT_PROOF_MS);
  try { await Promise.race([exited, deadline.promise]); }
  finally { clearTimeout(timer); }
}

export type SendLogRequest = (request: LogWriterRequest) => void;
export type ActiveThreadReply = Extract<ReturnType<typeof ThreadReplySchema.parse>, { kind: "committed" | "state-version" }>;

export function observeWriterThread(worker: Worker, ports: {
  onFault(): void;
  onReconcile(): void;
  onPruneDeferred(): void;
  onReady(send: SendLogRequest): void;
  onReply(reply: ActiveThreadReply): void;
  onExit(code: number, fault: unknown, ready: boolean): void;
}) {
  let fault: unknown, interrupted = false;
  let phase: "starting" | "reconciling" | "ready" = "starting";
  const recordFault = (error: unknown) => { fault ??= error; ports.onFault(); };
  const interrupt = (error: unknown) => {
    recordFault(error);
    if (interrupted) return;
    interrupted = true;
    void worker.terminate().catch(() => {});
  };
  const send: SendLogRequest = request => {
    try { worker.postMessage(request); }
    catch (error) { interrupt(error); }
  };
  worker.on("error", recordFault);
  worker.on("messageerror", interrupt);
  worker.on("exit", code => ports.onExit(code, fault, phase === "ready"));
  worker.on("message", (raw: unknown) => {
    if (fault !== undefined) return;
    try {
      const reply = ThreadReplySchema.parse(raw);
      if (reply.kind === "reconciling") {
        if (phase !== "starting") throw new Error("log-writer-unexpected-reconciling");
        phase = "reconciling";
        ports.onReconcile();
      } else if (reply.kind === "ready") {
        if (phase === "ready") throw new Error("log-writer-duplicate-ready");
        phase = "ready";
        ports.onReady(send);
      } else {
        if (phase !== "ready") throw new Error("log-writer-reply-before-ready");
        if (reply.kind === "prune-deferred") ports.onPruneDeferred();
        else ports.onReply(reply);
      }
    } catch (error) { interrupt(error); }
  });
  return interrupt;
}
