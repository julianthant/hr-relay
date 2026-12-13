import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import { WORKER_IDLE_TIMEOUT_MS, WORKER_READY_TIMEOUT_MS } from "../../../runtime/workers/worker-pool.js";
import { type RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { backendEntry, workerExecArgv } from "../../host/backend-entry.js";
import { copySigninFixtureWorkspace } from "../../config/runtime-isolation.js";
import { ReplySchema, type SettingsProcessRole, type WorkerReply, type WorkerRequest } from "./profile-settings-protocol.js";

type ProcessLifetime = Pick<RuntimeLifetimeLock, "port" | "share" | "observeOwnedChildClosure" | "assertOwnedChildClosed">;
const STOP_TIMEOUT_MS = 10_000;
const SAVE_REPLY_TIMEOUT_MS = 10_000;
const unavailable = () => new Error("profile-settings-worker-unavailable");
const commandClosureUnproved = () => new Error("settings-command-worker-close-unproved");
type Launch = { entry: string; profileId: string; lifetime: ProcessLifetime; profileEpoch: number };
type ProcessOptions = Launch & {
  role: SettingsProcessRole; fixture: boolean; readyTimeoutMs: number; assertCurrent: (() => void) | undefined;
  isClosing(): boolean; onExit(code: number | null, failed: () => void): void;
};

function spawn(options: ProcessOptions) {
  const { lifetime, profileId, profileEpoch, role, fixture, readyTimeoutMs } = options;
  const child = fork(fileURLToPath(backendEntry(options.entry)), [String(lifetime.port), profileId, String(profileEpoch), role, ...(fixture ? ["fixture"] : [])], {
    execArgv: workerExecArgv(), env: workerBootstrapEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => {});
  const startup = setTimeout(() => { failed(); child.kill("SIGKILL"); }, readyTimeoutMs);
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<WorkerReply>>>();
  const failed = () => {
    clearTimeout(startup);
    ready.reject(unavailable());
    for (const reply of pending.values()) reply.reject(unavailable());
    pending.clear();
  };
  child.on("error", failed);
  child.once("disconnect", failed);
  const exited = new Promise<void>(resolve => child.once("close", code => {
    options.onExit(code, failed);
    resolve();
  }));
  child.on("message", (input: unknown) => {
    const result = ReplySchema.safeParse(input);
    if (!result.success) { failed(); child.kill("SIGKILL"); return; }
    const reply = result.data;
    if (reply.kind === "ready") { clearTimeout(startup); ready.resolve(); }
    else if (reply.kind === "read" || reply.kind === "command") pending.get(reply.id)?.resolve(reply);
    else pending.get(reply.id)?.reject(unavailable());
  });
  let owned = false;
  try {
    const shared = lifetime.share(child);
    lifetime.observeOwnedChildClosure(child);
    owned = true;
    void shared.catch(() => { failed(); child.kill("SIGKILL"); });
  } catch {
    failed();
    child.kill("SIGKILL");
  }
  return workerClient(options, { child, ready, pending, failed, exited, owned });
}

function workerClient(options: ProcessOptions, connection: {
  child: ReturnType<typeof fork>; ready: ReturnType<typeof Promise.withResolvers<void>>;
  pending: Map<string, ReturnType<typeof Promise.withResolvers<WorkerReply>>>; failed: () => void; exited: Promise<void>; owned: boolean;
}) {
  const { lifetime, role, assertCurrent } = options;
  const { child, ready, pending, failed, exited, owned } = connection;
  return {
    async request(request: WorkerRequest, onReplyDeadline?: () => void) {
      const id = randomUUID(), reply = Promise.withResolvers<WorkerReply>();
      const timer = role === "editor" ? setTimeout(() => { failed(); child.kill("SIGKILL"); }, STOP_TIMEOUT_MS) : undefined;
      let replyTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await ready.promise;
        if (options.isClosing() || !child.connected) throw unavailable();
        assertCurrent?.();
        pending.set(id, reply);
        child.send({ ...request, id }, error => { if (error !== null) reply.reject(unavailable()); });
        if (onReplyDeadline !== undefined) replyTimer = setTimeout(onReplyDeadline, SAVE_REPLY_TIMEOUT_MS);
        return await reply.promise;
      } finally {
        clearTimeout(timer);
        clearTimeout(replyTimer);
        pending.delete(id);
      }
    },
    async close() {
      const stopped = ready.promise.then(() => {
        if (child.connected) child.send({ kind: "stop" }, error => { if (error !== null && child.connected) child.disconnect(); });
        return exited;
      }, () => exited);
      const deadline = Promise.withResolvers<never>();
      const timeout = setTimeout(() => {
        if (role === "editor") child.kill("SIGKILL");
        else { failed(); deadline.reject(commandClosureUnproved()); }
      }, STOP_TIMEOUT_MS);
      try {
        await Promise.race([stopped, deadline.promise]);
        if (owned) lifetime.assertOwnedChildClosed(child);
      } finally { clearTimeout(timeout); }
    },
  };
}

export function profileSettingsProcess(launch: Launch, role: SettingsProcessRole, assertCurrent?: () => void) {
  const fixture = copySigninFixtureWorkspace() !== undefined;
  const readyTimeoutMs = role === "ordinary-command" ? WORKER_READY_TIMEOUT_MS : STOP_TIMEOUT_MS;
  let worker: ReturnType<typeof spawn> | undefined;
  let closing: Promise<void> | undefined, stopping: Promise<void> | undefined;
  let closureFailure: Error | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequests = 0;
  const onExit = (code: number | null, failed: () => void) => {
    if (role === "ordinary-command" && code !== 0) closureFailure = commandClosureUnproved();
    failed();
    worker = undefined;
  };
  function stop(): Promise<void> {
    return stopping ??= (async () => {
      try {
        await worker?.close();
        if (closureFailure !== undefined) throw closureFailure;
      } catch (error) {
        closureFailure = error instanceof Error ? error : new Error("profile-settings-worker-close-unproved", { cause: error });
        throw closureFailure;
      } finally { stopping = undefined; }
    })();
  }

  return {
    async request(request: WorkerRequest, onReplyDeadline?: () => void) {
      if (closing !== undefined || closureFailure !== undefined) throw unavailable();
      clearTimeout(idleTimer);
      activeRequests += 1;
      try {
        if (stopping !== undefined) await stopping;
        if (closing !== undefined || closureFailure !== undefined) throw unavailable();
        return await (worker ??= spawn({ ...launch, role, fixture, readyTimeoutMs, assertCurrent, onExit, isClosing: () => closing !== undefined })).request(request, onReplyDeadline);
      } finally {
        activeRequests -= 1;
        if (activeRequests === 0 && closing === undefined && worker !== undefined && closureFailure === undefined) {
          idleTimer = setTimeout(() => { void stop().catch(() => {}); }, WORKER_IDLE_TIMEOUT_MS);
          idleTimer.unref();
        }
      }
    },
    close() {
      clearTimeout(idleTimer);
      return closing ??= stop();
    },
  };
}
