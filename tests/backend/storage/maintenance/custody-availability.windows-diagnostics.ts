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
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { captureNode } from "../../../support/helpers/owned-child.js";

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
  ...queryOutcomes.map(outcome => `process-query ${outcome}`)]);

function maskedStage(value: unknown) {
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
  const proxy = new Proxy(original, {
    apply(target, receiver: unknown, args: Parameters<typeof original>) {
      if (args[1]?.at(-1)?.includes("Add-Type -TypeDefinition")) compiles++;
      phases[phases.length - 1].calls++;
      return Reflect.apply<unknown, typeof args, ReturnType<typeof original>>(target, receiver, args);
    },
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
    refused(error: unknown) {
      const { stage, cause } = backupFailure(error);
      const code = cause && "code" in cause && typeof cause.code === "string" && /^[A-Z]+$/u.test(cause.code) ? cause.code : undefined;
      const label = cause && /^[a-z][a-z0-9-]{2,80}$/u.test(cause.message) ? cause.message : "unknown";
      phases[phases.length - 1].stage = stage === undefined ? code ?? label : maskedStage(stage);
    },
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

export const childDiagnostics = `
    const { channel } = await import("node:diagnostics_channel");
    const { profileProcessQuery } = await import("./src/backend/storage/maintenance/process-closure.ts");
    const { custodyFailureStage } = await import("./src/backend/storage/maintenance/windows-root-custody.ts");
    let calls = 0, stage, matched = false, injected = false;
    channel("relay.windows.process-query").subscribe(event => { if (event === "query") calls++; });
    const query = profileProcessQuery.spawnSync;
    profileProcessQuery.spawnSync = function (...args) {
      calls++;
      return query.apply(this, args);
    };
    channel("relay.windows.backup-refusal").subscribe(value => { stage = value; });
    function report(phase, error) {
      const seen = new Set();
      while (error instanceof Error && !seen.has(error)) {
        seen.add(error);
        stage ??= custodyFailureStage(error);
        error = error.cause;
      }
      process.stdout.write(["custody", phase, calls, matched, injected, stage ?? "unknown"].join(":") + "\\n");
    }
`;

function childReport(output: unknown) {
  const lines = typeof output === "string" ? output.split(/\r?\n/u) : [];
  const reports: string[] = [];
  for (const line of lines) {
    const match = /^custody:(move-start|move-published|move-refused|backup-start|backup-closure|close-injection|lock-start|lock-closure|close-complete):(\d{1,6}):(true|false):(true|false):(.+)$/u.exec(line);
    if (match) reports.push(`${match[1]} calls=${match[2]} matched=${match[3]} injected=${match[4]} stage=${maskedStage(match[5])}`);
  }
  return reports.join(" / ") || "child phase unavailable";
}

export async function maskedChild(child: ReturnType<typeof captureNode>) {
  let report = "child phase unavailable";
  onTestFailed(() => { process.stderr.write(`Windows backup ${report}\n`); });
  try {
    const result = await child;
    report = childReport(result.stdout);
    return result;
  } catch (error) {
    report = childReport(error instanceof Error && "stdout" in error ? error.stdout : undefined);
    const code = error instanceof Error && "code" in error && error.code === 73 ? 73 : "unexpected";
    throw Object.assign(new Error(report), { code });
  }
}

const closeHook = `
    const stream = fs.createReadStream;
    const close = fs.close;
    let target;
    fs.createReadStream = (path, options) => {
      const reader = stream(path, options);
      if (String(path).endsWith(".sqlite.tmp")) reader.once("open", fd => { target = fd; });
      return reader;
    };
    function finishClose(fd, error, callback) {
      if (fd !== target) return callback(error);
      matched = true;
      if (!error) injected = true;
      target = undefined;
      callback(error ?? new Error("close failed"));
    }
    const nativeError = new Error("native close failed");
    target = -1;
    finishClose(-1, nativeError, error => assert.equal(error, nativeError));
    assert.ok(matched);
    assert.equal(injected, false);
    matched = false;
    fs.close = (fd, callback) => close(fd, error => finishClose(fd, error, callback));
`;

export async function checkCloseFailure(workspace: string) {
  const { stderr } = await maskedChild(captureNode(["--import", testProcessImport(), "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { backupNotedPeopleAtCleanShutdown } from "./src/backend/app/composition/shutdown-backup.ts";
    import { hasUnprovedSourceClosure } from "./src/backend/storage/source-closure.ts";
    import { systemClock } from "./src/rules/time/clock.ts";
    ${childDiagnostics}
    ${closeHook}
    syncBuiltinESMExports();
    const lock = await RuntimeLifetimeLock.acquire(0);
    report("backup-start");
    try {
      await assert.rejects(backupNotedPeopleAtCleanShutdown(process.argv[1], lock, systemClock), hasUnprovedSourceClosure, "backup-closure");
    } finally { report("backup-closure"); }
    report("close-injection");
    assert.ok(matched, "close-target");
    report("lock-start");
    try {
      await assert.rejects(lock.close(), hasUnprovedSourceClosure, "lock-closure");
    } finally { report("lock-closure"); }
    report("close-complete");
    process.exit(0);
  `, workspace], { env: credentialKeychainTestEnvironment(process.env), timeoutMs: 60_000 }));
  assert.doesNotMatch(stderr, /Backup not made|Backup made/u);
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
