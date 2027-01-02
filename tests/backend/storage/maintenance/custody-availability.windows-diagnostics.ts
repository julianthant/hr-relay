import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import nativeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { onTestFailed, onTestFinished, vi } from "vitest";
import * as entry from "../../../../src/backend/app/host/backend-entry.js";
import { backupNotedPeopleAtCleanShutdown } from "../../../../src/backend/app/composition/shutdown-backup.js";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { WindowsQueryCloseError } from "../../../../src/backend/storage/maintenance/windows-query-host.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { windowsAttempt } from "../../../../src/backend/storage/maintenance/windows-backup-attempt.js";
import { createPrivateDirectory } from "../../../../src/backend/storage/private-path.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { WindowsProfileCopy } from "../../../support/helpers/windows-profile-template.js";
import { profileProcessQuery, queryOutcomes } from "../../../../src/backend/storage/maintenance/process-closure.js";
import { custodyFailureStage } from "../../../../src/backend/storage/maintenance/windows-root-custody.js";

export function backupFailure(error: unknown) {
  const seen = new Set<Error>();
  let stage: ReturnType<typeof custodyFailureStage>, cause = error;
  while (cause instanceof Error && !seen.has(cause)) {
    seen.add(cause);
    stage ??= custodyFailureStage(cause);
    if (cause.cause === undefined) return { stage, cause };
    cause = cause.cause;
  }
  return { stage, cause: undefined };
}

const stages = new Set(["inventory", "process-query", "protected-set-drift", "restart-manager",
  ...["entry", "streams", "exclusive"].flatMap(step => [`inventory ${step} retirement`, `inventory ${step} other`]),
  ...queryOutcomes.map(outcome => `process-query ${outcome}`)]);

export function maskedStage(value: unknown) {
  return typeof value === "string" && stages.has(value) ? value : "unknown";
}

function failReaderClose(root: string) {
  const post: unknown = Reflect.get(Worker.prototype, "postMessage");
  if (typeof post !== "function") throw new Error("fixture worker postMessage missing");
  const readers = new WeakSet<Worker>();
  let failures = 0;
  const hook = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, ...args) {
    const message: unknown = args[0];
    if (message && typeof message === "object" && "root" in message && message.root === root && "volume" in message) readers.add(this);
    if (message === "close" && readers.has(this)) {
      failures++;
      Reflect.apply(post, this, ["abort"]);
      return;
    }
    Reflect.apply(post, this, args);
  });
  return { count: () => failures, [Symbol.dispose]() { hook.mockRestore(); } };
}

export async function checkReaderStartup(f: WindowsProfileCopy, clock: Clock, scenario: "empty" | "launch" | "cleanup close" | "shutdown close") {
  const profileId = f.admission.profileBinding.profileId;
  f.admission.release();
  f.machine.release();
  using close = failReaderClose(f.stateRoot);
  if (scenario === "shutdown close") {
    writePendingShutdownBackup(f.workspace, [profileId]);
    await assert.rejects(backupNotedPeopleAtCleanShutdown(f.workspace, f.lifetime, clock), (error: unknown) =>
      error instanceof Error && error.name === "AutomaticShutdownBackupError" && error.cause instanceof WindowsQueryCloseError);
    assert.equal(close.count(), 1);
    assert.deepEqual(readPendingShutdownBackup(f.workspace), new Set([profileId]));
    return;
  }
  const interrupted = scenario !== "empty";
  const directory = join(f.stateRoot, "backups", "authority");
  const prefix = ".authority-" + randomUUID();
  createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
  if (interrupted) {
    const folder = join(directory, prefix + ".logs.tmp");
    createPrivateDirectory(folder, { mode: 0o700 });
    windowsAttempt(folder, new Map());
  }
  const original = entry.backendEntry;
  const reader = (module: string | URL) => /\/windows-query-worker\.[jt]s$/u.test(String(module));
  using launches = vi.spyOn(entry, "backendEntry").mockImplementation(module => {
    if (scenario !== "launch" || !reader(module)) return original(module);
    throw new Error("synthetic reader launch failure");
  });
  using warnings = vi.spyOn(process.stderr, "write");
  await initializeRegisteredPersonStores(f.workspace, f.lifetime, { primaryDisplay: null }, clock);
  assert.equal(launches.mock.calls.filter(([module]) => reader(module)).length, Number(interrupted));
  assert.deepEqual(startupStandingForProfile(f.lifetime, profileId), { standing: "open" });
  assert.equal(warnings.mock.calls.filter(([message]) => String(message).includes("Backup clean-up is not finished.")).length, Number(interrupted));
  assert.equal(close.count(), Number(scenario === "cleanup close"));
  assert.deepEqual(nativeFs.readdirSync(directory).sort(), scenario === "launch" ? [prefix + ".attempt", prefix + ".logs.tmp"] : []);
}

export function checkTraceCleanup() {
  const original = profileProcessQuery.spawnSync;
  const later = new Proxy(original, {});
  onTestFinished(() => {
    try {
      assert.equal(profileProcessQuery.spawnSync, original);
      profileProcessQuery.spawnSync = later;
      trace[Symbol.dispose]();
      assert.equal(profileProcessQuery.spawnSync, later);
    } finally {
      if (profileProcessQuery.spawnSync === later) profileProcessQuery.spawnSync = original;
    }
  });
  const trace = traceBackup("move-child");
  assert.notEqual(profileProcessQuery.spawnSync, original);
}

function refusalStage(error: unknown) {
  const { stage, cause } = backupFailure(error);
  const code = cause && "code" in cause && typeof cause.code === "string" && /^[A-Z]+$/u.test(cause.code) ? cause.code : undefined;
  const label = cause && /^[a-z][a-z0-9-]{2,80}$/u.test(cause.message) ? cause.message : "unknown";
  return stage === undefined ? code ?? label : maskedStage(stage);
}

function countSpawns(original: typeof profileProcessQuery.spawnSync, spawned: (compiled: boolean) => void) {
  return new Proxy(original, {
    apply(target, receiver: unknown, args: Parameters<typeof original>) {
      spawned(args[1]?.at(-1)?.includes("Add-Type -TypeDefinition") === true);
      return Reflect.apply<unknown, typeof args, ReturnType<typeof original>>(target, receiver, args);
    },
  });
}

export function traceBackup(initial: "wal-shutdown" | "move-child" | "runtime-start") {
  const phases: { phase: string; calls: number; stage: string }[] = [{ phase: initial, calls: 0, stage: "unknown" }];
  const activity = channel("relay.windows.process-query");
  let compiles = 0;
  const query = (event: unknown) => {
    if (event === "compiled") compiles++;
    else if (event === "query") phases[phases.length - 1].calls++;
  };
  const refusal = channel("relay.windows.backup-refusal");
  const record = (stage: unknown) => { phases[phases.length - 1].stage = maskedStage(stage); };
  const original = profileProcessQuery.spawnSync;
  const proxy = countSpawns(original, compiled => {
    if (compiled) compiles++;
    phases[phases.length - 1].calls++;
  });
  let disposed = false;
  const trace = {
    warning: false,
    assertSingleCompile() {
      assert.equal(compiles, 1);
      assert.ok(phases[0].calls >= 4);
    },
    failed(error: unknown): never {
      record(backupFailure(error).stage);
      throw error;
    },
    phase(phase: string) { phases.push({ phase, calls: 0, stage: "unknown" }); },
    refused(error: unknown) { phases[phases.length - 1].stage = refusalStage(error); },
    [Symbol.dispose]() {
      if (disposed) return;
      disposed = true;
      activity.unsubscribe(query);
      refusal.unsubscribe(record);
      if (profileProcessQuery.spawnSync === proxy) profileProcessQuery.spawnSync = original;
    },
  };
  onTestFailed(() => {
    process.stderr.write(`Windows backup ${JSON.stringify({ phases, compiles, warning: trace.warning })}\n`);
  });
  onTestFinished(trace[Symbol.dispose]);
  activity.subscribe(query);
  refusal.subscribe(record);
  profileProcessQuery.spawnSync = proxy;
  return trace;
}

const payloadObserver: { reads?: ReturnType<typeof spyOnOpenSync>; watchers: number } = { watchers: 0 };
function spyOnOpenSync() {
  const reads = vi.spyOn(nativeFs, "openSync");
  syncBuiltinESMExports();
  return reads;
}
export function watchPayloadReads(paths: readonly string[]) {
  const watched = new Set(paths), reads = payloadObserver.reads ??= spyOnOpenSync(), start = reads.mock.calls.length;
  payloadObserver.watchers += 1;
  let open = true;
  return {
    assertUnread() { assert.deepEqual(reads.mock.calls.slice(start).filter(args => watched.has(String(args[0]))), [], "maintenance payload opened before refusal"); },
    close() {
      if (!open) return;
      open = false;
      payloadObserver.watchers -= 1;
      if (payloadObserver.watchers > 0) return;
      payloadObserver.reads = undefined;
      reads.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

export function refusedBackup(error: unknown, reason: string, injected?: boolean) {
  const { stage, cause } = backupFailure(error);
  const wrapped = error instanceof Error && error.name === "AutomaticShutdownBackupError" && error.cause !== undefined;
  if (injected !== undefined && (!wrapped || cause?.message !== reason)) assert.fail(`stage=${stage ?? "unknown"} injected=${injected}`);
  assert.ok(wrapped && cause);
  assert.equal(cause.message, reason);
  return true;
}
