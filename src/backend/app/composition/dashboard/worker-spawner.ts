import { spawn as spawnChildProcess, type ChildProcess } from "node:child_process";
import { backendEntry } from "../../host/backend-entry.js";
import { createWindowsJob } from "../../../runtime/windows-job.js";
import { createNominatimGeocodeAdapter } from "../../../processing/providers/geocode-adapters.js";
import { connectWorkflowBrowserChild, type createWorkflowBrowserServer } from "../../../runtime/browser/workflow-browser-server.js";
import { createIpcRouter, createWorkerLogReceiver, isWorkerIpcChannelClosed } from "../../../runtime/workers/worker-ipc-router.js";
import { WORKER_LOG_PREFIX, WORKER_MESSAGE_PREFIX, type WorkerLogAck } from "../../../runtime/workers/worker-messages.js";
import type { LogWriter } from "../../../storage/events/log-writer.js";
import { reconcileExitEffects } from "../../../runtime/workers/worker-pool-settlement.js";
import { attachWorkerOcrMode } from "../worker/ocr-access.js";
import { lstatSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "../../../../models/config/schema.js";
import { createNativeBrowserProbe } from "../../../runtime/browser/native-browser.js";
import { WorkerPoolError, type WorkerPoolMember, type WorkerProcessPort } from "../../../runtime/workers/worker-pool.js";
import { RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { assertPrivateProfilePath, createBrowserRoots } from "../../../storage/browser-roots.js";

import type { WorkerPoolCompositionInput } from "./worker-process.js";

export interface WorkerCliLaunchSpec {
  readonly command: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly prefixArgs: readonly string[];
  readonly cwd: string;
}
export interface WorkerSpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}
export type WorkerProcessSpawner = (request: WorkerSpawnRequest) => WorkerProcessPort & { readonly nativeProcess?: ChildProcess };
export function profileCleanup(input: WorkerPoolCompositionInput, { profileId, children }: { profileId: string; children: Map<string, ChildProcess> }) {
  const settleProfiles = async (member: WorkerPoolMember, mode: "recover" | "remove"): Promise<void> => {
    const roots = createBrowserRoots(input.admission), lifetime = input.admission.lifetime;
    const stoppedProcess = children.get(member.workerId);
    const retained = roots.inventory().roots.filter(row => row.profileId === profileId && row.owner.kind === "worker" && row.owner.workerId === member.workerId
      && (mode === "remove" || row.launch.state !== "closed" || row.native !== undefined));
    if (retained.length !== 0 && (stoppedProcess === undefined || !(lifetime instanceof RuntimeLifetimeLock))) throw new WorkerPoolError("WORKER_REMOVAL_CHILD_CLOSE_UNPROVED");
    if (stoppedProcess !== undefined && lifetime instanceof RuntimeLifetimeLock) await lifetime.awaitOwnedChildClosed(stoppedProcess);
    for (const row of retained) {
      const profileDirectory = join(input.admission.browserRegistry.captureBrowserRegistryContext().machineRoot, row.directory);
      await roots.withUnused(profileDirectory, createNativeBrowserProbe({ clock: input.clock, scheduler: input.scheduler,
        closeProofMs: ConfigSchema.shape.browser.parse(undefined).closeProofMs, launchTimeoutMs: ConfigSchema.shape.timeouts.parse(undefined).sessionAcquireMs,
        signal: new AbortController().signal }), async ({ remove }) => { if (mode === "remove") remove(); },
      { profileId: row.profileId, profileRoot: input.profileRoot, profileDirectory, credentialFingerprint: row.credentialFingerprint,
        owner: { kind: "worker", database: input.database, workerId: member.workerId, ...(stoppedProcess === undefined ? {} : { stoppedProcess }) } });
    }
  };
  const removeProfiles = async (member: WorkerPoolMember): Promise<void> => {
    await settleProfiles(member, "remove");
    const directory = join(input.profileRoot, `w${String(member.ordinal)}`);
    assertPrivateProfilePath(input.profileRoot, directory);
    if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) rmdirSync(directory);
    children.delete(member.workerId);
  };
  return { settleProfiles, removeProfiles };
}

export function spawnWorkerProcess(request: WorkerSpawnRequest) {
  const args = [...request.args];
  const job = process.platform === "win32" ? createWindowsJob() : undefined;
  try {
    if (job) {
      const preload = backendEntry(new URL("../../host/windows-worker-job.js", import.meta.url));
      args.unshift(`--import=${preload.href}`);
      args.push(job.name);
    }
    const child = spawnChildProcess(request.command, args, {
      cwd: request.cwd,
      env: request.environment,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    if (job) {
      if (child.pid === undefined) job.close();
      else child.once("exit", job.close);
    }
    const kill: WorkerProcessPort["kill"] = signal => {
      if (!job) return signal === undefined ? child.kill() : child.kill(signal);
      try {
        return job.close();
      } catch (error) {
        child.emit("error", error);
        return false;
      }
    };
    return { child, kill };
  } catch (error) {
    job?.close();
    throw error;
  }
}

export function realWorkerProcessSpawner(lock: RuntimeLifetimeLock, nominatim: ReturnType<typeof createNominatimGeocodeAdapter>,
  logWriter?: Pick<LogWriter, "publish" | "flush" | "reconcile" | "reportFault">,
  services?: Readonly<{ readOcrMode?: Parameters<typeof attachWorkerOcrMode>[2]; browser?: ReturnType<typeof createWorkflowBrowserServer> }>): WorkerProcessSpawner {
  return (request) => {
    lock.assertHeld();
    const { child, kill } = spawnWorkerProcess(request);
    let workerMessage: (message: unknown) => void = () => undefined;
    let reconcileExit: WorkerProcessPort["reconcileExit"];
    if (child.pid !== undefined) {
      const { logReceiver, router, failLog } = attachMessages(child, message => workerMessage(message), logWriter);
      nominatim.attach(child, router);
      if (services?.readOcrMode !== undefined) attachWorkerOcrMode(router, (message, done) => { child.send(message, done); }, services.readOcrMode);
      const releaseBrowser = services?.browser === undefined ? undefined : connectWorkflowBrowserChild(services.browser, child,
        request.args[request.args.indexOf("--worker-id") + 1], { router, fail: failLog });
      if (logWriter !== undefined || releaseBrowser !== undefined) reconcileExit = async ({ code, signal }) => {
        const logged = logWriter === undefined || (logReceiver?.drained === true && code === 0 && signal === null) ? undefined
          : logWriter.reconcile().catch((error: unknown) => { logWriter.reportFault(error); throw error; });
        await reconcileExitEffects(releaseBrowser?.(), logged);
      };
      child.once("close", () => router.close());
      let transfer: Promise<void>;
      try { transfer = lock.share(child); lock.observeOwnedChildClosure(child); }
      catch (error) { transfer = Promise.reject(error instanceof Error ? error : new Error("worker lifetime transfer failed", { cause: error })); }
      void transfer.catch((error: unknown) => {
        kill("SIGKILL");
        child.emit("error", error);
      });
    }
    const port: ReturnType<WorkerProcessSpawner> = {
      nativeProcess: child,
      pid: child.pid,
      send: (message, callback) => { child.send(message, error => { callback(error ?? null); }); },
      kill,
      disconnect: () => { if (child.connected) child.disconnect(); },
      onDisconnect: listener => { child.on("disconnect", listener); },
      onExit: listener => { child.once("exit", listener); },
      ...(reconcileExit === undefined ? {} : { reconcileExit }),
      onError: listener => { child.on("error", listener); },
      onWorkerMessage: listener => { workerMessage = listener; },
    };
    return Object.freeze(port);
  };
}

function attachMessages(child: ChildProcess, workerMessage: (message: unknown) => void,
  logWriter: Parameters<typeof realWorkerProcessSpawner>[2]) {
  let logEnabled = false;
  const failLog = (error: unknown) => {
    if (!child.connected) return;
    child.emit("error", new Error("worker-log-channel-failed", { cause: error }));
    if (child.connected) child.disconnect();
  };
  const sendLog = (message: WorkerLogAck | { kind: "worker-log-enabled" }) => {
    if (child.connected) child.send(message, error => {
      if (error !== null && !isWorkerIpcChannelClosed(error)) failLog(error);
    });
  };
  const logReceiver = logWriter === undefined ? undefined : createWorkerLogReceiver(logWriter, sendLog, failLog);
  const router = createIpcRouter({ on: (event, listener) => child.on(event, listener), off: (event, listener) => child.off(event, listener),
    disconnect: () => { if (child.connected) child.disconnect(); } }, error => { child.emit("error", error); });
  router.register(WORKER_MESSAGE_PREFIX, message => {
    if (message.kind.startsWith(WORKER_LOG_PREFIX)) {
      try {
        if (logReceiver === undefined || !logEnabled) throw new Error("worker-log-channel-unavailable");
        logReceiver.receive(message);
      } catch (error) { failLog(error); }
      return;
    }
    if (message.kind === "worker-ready" && logWriter !== undefined && !logEnabled) {
      logEnabled = true;
      sendLog({ kind: "worker-log-enabled" });
    }
    workerMessage(message);
  });
  return { logReceiver, router, failLog };
}
