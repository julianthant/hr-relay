import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface KeepAwakeOptions {
  readonly sendWake?: (message: { type: "relay-keep-awake"; needed: boolean }) => void;
  readonly platform?: NodeJS.Platform;
  readonly pid?: number;
  readonly startProcess?: (command: string, args: readonly string[]) => ChildProcess;
  readonly debugEvents: { emit(input: unknown): unknown };
}

type Holder = { process: ChildProcess; closed: Promise<void>; settled: boolean; failed: boolean; stopping: boolean };

async function closeHolder(holder: Holder) {
  holder.stopping = true;
  const child = holder.process;
  if (!holder.settled && child.pid !== undefined && child.exitCode === null && child.signalCode === null
    && !child.kill("SIGTERM")) throw new Error("keep-awake-stop-failed");
  await holder.closed;
}

function windowsKeepAwake(input: KeepAwakeOptions) {
  let awake = false;
  let stopped = false;
  const send: NonNullable<KeepAwakeOptions["sendWake"]> = input.sendWake ?? (message => {
    if (!process.connected) return;
    process.send?.(message, (error: Error | null) => {
      if (error) input.debugEvents.emit({ category: "boot", phase: "failed", area: "keep-awake",
        reason: "keep-awake-channel-failed", correlationId: randomUUID() });
    });
  });
  async function update(needed: boolean) {
    const next = needed && !stopped;
    if (next === awake) return;
    send({ type: "relay-keep-awake", needed: next });
    awake = next;
  }
  return Object.freeze({ update, stop() {
    stopped = true;
    return update(false);
  } });
}

export function createKeepAwake(input: KeepAwakeOptions) {
  if ((input.platform ?? process.platform) === "win32") return windowsKeepAwake(input);
  const startProcess = input.startProcess ?? ((command, args) => spawn(command, args, { stdio: "ignore" }));
  const report = (reason: string) => input.debugEvents.emit({ category: "boot", phase: "failed",
    area: "keep-awake", reason, correlationId: randomUUID() });
  let holder: Holder | undefined;
  let stopped = false, attempted = false, needed = false;
  let pending: Promise<void> | undefined;

  const reconcile = async (): Promise<void> => {
    try {
      if ((input.platform ?? process.platform) !== "darwin") return;
      if (!needed || stopped) {
        if (holder !== undefined) {
          await closeHolder(holder);
          holder = undefined;
        }
        attempted = false;
      }
      if (!needed || stopped || attempted) return;
      attempted = true;
      let child: ChildProcess;
      try { child = startProcess("/usr/bin/caffeinate", ["-i", "-w", String(input.pid ?? process.pid)]); }
      catch { report("keep-awake-start-failed"); return; }
      const completion = Promise.withResolvers<void>();
      const owned = { process: child, closed: completion.promise,
        settled: false, failed: false, stopping: false };
      holder = owned;
      child.once("error", () => { owned.failed = true; report("keep-awake-start-failed"); });
      child.once("close", () => {
        owned.settled = true;
        completion.resolve();
        if (!owned.stopping && !owned.failed) report("keep-awake-exited");
      });
    } finally {
      pending = undefined;
    }
  };
  const update = (next: boolean): Promise<void> => {
    needed = next;
    return pending ??= Promise.resolve().then(reconcile);
  };
  return Object.freeze({ update, stop(): Promise<void> { stopped = true; return update(false); } });
}
