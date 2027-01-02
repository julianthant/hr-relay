import { channel } from "node:diagnostics_channel";
import { Writable } from "node:stream";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { isNativeKoffi } from "../../../src/backend/app/host/native-koffi.js";
import { captureNode, spawnIpcNode } from "./owned-child.js";

function loadKernel() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (!isNativeKoffi(native)) throw new Error("windows-runtime-job-unavailable");
  return native.load("kernel32.dll");
}

function createJob() {
  const kernel = loadKernel();
  const create = kernel.func("void * __stdcall CreateJobObjectW(void *, str16)");
  const configure = kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)");
  const open = kernel.func("void * __stdcall OpenProcess(uint32, int, uint32)");
  const assign = kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const terminate = kernel.func("int __stdcall TerminateJobObject(void *, uint32)");
  const query = kernel.func("int __stdcall QueryInformationJobObject(void *, int, void *, uint32, void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const job: unknown = create(null, null);
  if (job === null) throw new Error("windows-runtime-job-create");
  function release(handle: unknown) {
    if (!close(handle)) throw new Error("windows-runtime-job-release");
  }
  let failed = false;
  function stop() {
    if (!terminate(job, 1)) failed = true;
  }
  return {
    stop,
    assign(pid: number) {
      const limits = Buffer.alloc(144);
      limits.writeUInt32LE(0x2000, 16);
      if (!configure(job, 9, limits, limits.length)) throw new Error("windows-runtime-job-configure");
      const child: unknown = open(0x0101, 0, pid);
      if (child === null) throw new Error("windows-runtime-job-open");
      try {
        if (!assign(job, child)) throw new Error("windows-runtime-job-assign");
      } finally {
        release(child);
      }
    },
    async dispose() {
      try {
        stop();
        if (failed) throw new Error("windows-runtime-job-terminate");
        const accounting = Buffer.alloc(48);
        const deadline = AbortSignal.timeout(5000);
        for (;;) {
          if (!query(job, 1, accounting, accounting.length, null)) throw new Error("windows-runtime-job-query");
          if (accounting.readUInt32LE(40) === 0) return;
          await delay(10, undefined, { signal: deadline });
        }
      } finally {
        release(job);
      }
    },
  };
}

export type WindowsRun = {
  executable: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; deadline: AbortSignal;
  custody: { uncertain: boolean };
};

const gate = 'const chunks = [];\nfor await (const chunk of process.stdin) chunks.push(chunk);\nif (Buffer.concat(chunks).toString() !== "go") process.exit(1);';
const preload = "--import=data:text/javascript," + encodeURIComponent(gate);

async function withWindowsJob<T>(options: WindowsRun, run: (job: ReturnType<typeof createJob>) => Promise<T>) {
  options.deadline.throwIfAborted();
  const job = createJob();
  options.custody.uncertain = true;
  try {
    return await run(job);
  } finally {
    await job.dispose().catch((cause: unknown) => {
      throw new Error("Windows child exit unproved. Preserved the runtime test folder.", { cause });
    });
    options.custody.uncertain = false;
  }
}

export function captureWindowsTree(args: string[], options: WindowsRun) {
  return withWindowsJob(options, async job => {
    const result = captureNode([preload, ...args], { ...options, signal: options.deadline });
    const child = result.child;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.once("exit", job.stop);
    try {
      if (child.pid === undefined || !child.stdin) throw new Error("windows-runtime-job-start");
      job.assign(child.pid);
      child.stdin.end("go");
      return await result;
    } catch (error) {
      child.kill();
      await Promise.allSettled([result]);
      throw error;
    } finally {
      await closed;
    }
  });
}

const workerSteps = [
  "acquireWorker", "acquireSharedRuntimeAdmission", "admitRunner", "installProcessCrashHandlers", "assertNoMigratedEnvironmentKeys",
  "dispatchAdmitted", "runCli", "startRebuildRuntime", "parseWorkerArguments", "openWorker", "captureSelectedProfileStorage",
  "readWorkerStartup", "issueProfileAdmission", "openWorkerAuthority", "readWorkerSlot", "bindWorkerSlot", "acquireWorkerProfileSlot",
  "resolveProfileSettings", "workerServices", "workerChannel", "runWorkerLoop", "executeWorker", "finishWorker", "runOwnedWorker",
  "composeWorkerRuntime", "runAdmittedEnvironmentBootstrap", "runWorker", "acquireInstallation", "heldCanonical",
  "parseWorkerArgumentSyntax", "createWorkerExecution", "requireRuntimeAdmission", "assertProfileBrowserRoot", "requireActive",
  "createCredentialStore", "createDuoCredentialStore", "bindWorkerResources", "listenForStop", "connectParent", "runWithGates",
  "assertCurrent", "assertProfileRuntime", "assertAuthorityDatabase", "admitProfile", "resolveConfigWithProvenance", "createWorkflowBrowserClient",
  "createRunResourcesFactory", "createContentAddressedArtifactWriter", "composeRuntimePreflight", "startTimeline", "bindSessions", "restrictModules",
  "admitInstallationWorkspace", "prepareRuntimeInstallation", "acquireCustody", "prepareLeaseMethods", "assertLocatorRootOwnership",
  "readLocator", "privateDirectory", "privateFile", "readStrict", "dataDirectory", "assertClaimCustody", "readProfileEvidence",
  "readSettings", "readBootSettings", "assertNoSymlinkComponents", "readProfileRegistry", "openDatabase", "readPrivateFile",
  "loadNative", "loadBindings", "assertNativePath", "verifyWindowsRuntime", "releaseWorker", "closeAuthority", "requireFact",
];

const workerCodes = [
  "INTERNAL_FAILURE", "ENOENT", "EACCES", "EPERM", "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_SQLITE_ERROR",
  "RUNTIME_CUSTODY_UNCERTAIN", "WORKER_EXITED", "ERR_DLOPEN_FAILED", "WINDOWS_PRIVATE_PATH_REFUSED", "ERR_IPC_CHANNEL_CLOSED",
  "ERR_INVALID_ARG_TYPE", "ERR_INVALID_STATE", "ERR_UNSUPPORTED_ESM_URL_SCHEME", "ERR_PACKAGE_PATH_NOT_EXPORTED",
];
const workerNames = ["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "AggregateError", "ZodError",
  "RuntimeCustodyUncertainError", "WorkerControlRefusal", "CredentialKeyCustodyError", "ApplicationDataWorkspaceRefusedError"];

const workerRefusals = [
  "profile-onboarding-incomplete", "profile-session-stale", "profile-machine-authority-required", "profile-bound-authority-required",
  "profile-storage-root-disappeared", "profile-storage-claim-changed", "profile-storage-claim-unavailable", "runtime-lifetime-required",
  "runtime-lifetime-admission-mismatch", "runtime-lifetime-workspace-unproved", "runtime-lifetime-installation-required",
  "worker-launch-ipc-required", "worker-launch-profile-changed", "worker-slot-unavailable", "worker-runtime-lifetime-lock-required",
  "runtime-parent-channel-required", "worker-execution-registry-mismatch", "runtime-module-mismatch", "runtime-native-mismatch",
  "settings-initialization-required", "profile-machine-authority-changed", "profile-registry-continuity-mismatch",
];

const workerTrace = String.raw`
  import { writeSync } from "node:fs";
  const refusals = new Set(${JSON.stringify(workerRefusals)});
  const steps = new Set(${JSON.stringify(workerSteps)});
  const format = Error.prepareStackTrace;
  Error.stackTraceLimit = 64;
  Error.prepareStackTrace = (error, frames) => {
    const stepName = frame => frame.getFunctionName()?.replace(/\d+$/u, "");
    const step = frames.find(frame => steps.has(stepName(frame)));
    const reason = typeof error.message === "string" ? error.message.replace(/^runtime-control: /u, "") : "";
    if (refusals.has(reason)) writeSync(2, "worker-refusal:" + reason + "\n");
    if (step) {
      writeSync(2, "worker-step:" + stepName(step) + ":" + step.getLineNumber() + ":" + step.getColumnNumber() + "\n");
      const origin = frames[0];
      writeSync(2, "worker-origin:" + origin.getLineNumber() + ":" + origin.getColumnNumber() + "\n");
    }
    if (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND") {
      const name = /^Cannot find (?:package|module) '((?:@[a-z0-9_-]+\/)?[a-z0-9_-][a-z0-9._-]*)(?:\/[^']*)?'/iu.exec(error.message)?.[1];
      if (name) writeSync(2, "worker-package:" + name + "\n");
    }
    return format(error, frames);
  };
`;

function workerDetails(stderr: string, code: string) {
  const origin = /^worker-origin:(\d+:\d+)$/gmu;
  const location = Array.from(stderr.matchAll(origin)).at(-1)?.[1];
  const missing = code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
  const name = missing && /^worker-package:((?:@[a-z0-9_-]+\/)?[a-z0-9_-][a-z0-9._-]*)$/imu.exec(stderr)?.[1];
  const refusal = Array.from(stderr.matchAll(/^worker-refusal:([a-z-]+)$/gmu)).at(-1)?.[1];
  const reason = refusal && workerRefusals.includes(refusal) ? " " + refusal : "";
  return reason + (location ? " origin " + location : "") + (name ? " " + name : "");
}

export function ipcFailure(stderr: string, phase: string) {
  const steps = Array.from(stderr.matchAll(/^worker-step:(\w+):(\d+:\d+)$/gmu));
  const step = steps.filter(match => workerSteps.includes(match[1])).at(-1);
  const location = step ? ` ${step[1]}:${step[2]}` : "";
  const failure = /^\{"code":"WORKER_EXIT_FAILED","causes":\[\{"name":"(\w+)","code":"(\w+)"/mu.exec(stderr);
  if (!failure) return phase + location + " IPC_EXIT";
  const code = workerCodes.includes(failure[2]) ? failure[2] : "UNCLASSIFIED";
  const name = workerNames.includes(failure[1]) ? failure[1] : "UnknownError";
  return phase + location + " WORKER_EXIT_FAILED " + code + " " + name + workerDetails(stderr, code);
}

function traceWorker(args: string[]) {
  const index = args.indexOf("worker");
  if (index < 2 || args[index - 1] !== "cli") return args;
  return [...args.slice(0, index - 2), "--import=data:text/javascript," + encodeURIComponent(workerTrace), ...args.slice(index - 2)];
}

type IpcChild = ReturnType<typeof spawnIpcNode>;

export function runWindowsIpc(args: string[], options: WindowsRun, connect?: (child: IpcChild, fail: (error: unknown) => void) => Promise<void> | void) {
  return withWindowsJob(options, async job => {
    const child = spawnIpcNode(traceWorker(args), options, !connect);
    let phase = args.includes("worker") ? "before-ready" : connect ? "dashboard" : "browser-launcher";
    child.on("message", (message: unknown) => {
      if (message && typeof message === "object" && "kind" in message && message.kind === "worker-ready") phase = "after-ready";
    });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.once("exit", job.stop);
    let failure: Error | undefined;
    const fail = (error: unknown) => {
      if (failure) return;
      failure = error instanceof Error ? error : new Error("windows-runtime-ipc-failed", { cause: error });
      child.kill();
    };
    child.on("error", fail);
    const gate = child.stdio.at(connect ? 4 : 5);
    let stdout = "";
    let stderr = "";
    try {
      if (child.pid === undefined || !(gate instanceof Writable) || !child.stdout || !child.stderr) throw new Error("windows-runtime-ipc-start");
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      job.assign(child.pid);
      gate.on("error", fail);
      gate.end(Buffer.of(1));
      await connect?.(child, fail);
      await closed;
      if (failure !== undefined) throw failure;
      if (child.exitCode !== 0) throw new Error(`Windows IPC child exited with ${child.signalCode ?? child.exitCode}: ${ipcFailure(stderr, phase)}`);
      return stdout;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  });
}

export const queryPhases = ["compiled", "query", "protected-process", "worker-timeout", "compile-timeout", "query-timeout"];

export function watchQueryPhase() {
  const activity = channel("relay.windows.process-query");
  let phase = "before-compile";
  const update = (event: unknown) => {
    if (typeof event === "string" && queryPhases.includes(event)) phase = event;
  };
  activity.subscribe(update);
  return { current: () => phase, [Symbol.dispose]() { activity.unsubscribe(update); } };
}
