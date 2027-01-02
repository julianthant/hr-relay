import { fileURLToPath } from "node:url";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { acquireRuntimeLifetimeLock, receiveRuntimeLifetimeLock, RuntimeAlreadyRunningError, RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from '../../storage/source-closure.js';

import { resolve } from "node:path";
import { hostConfigFacts, type HostConfigFacts } from "../../../models/config/host-display.js";
import { assertNoMigratedEnvironmentKeys,hostAwareResolutionEnvironmentAsync } from "../../../models/config/secrets.js";
import { systemClock } from "../../../rules/time/clock.js";
import { acquireExclusiveRuntimeAdmission,RuntimeAdmission } from "../../storage/admission/admission.js";
import { acquireDashboardEntrypointAdmission, acquireEntrypointAdmission } from "../../storage/admission/bootstrap-admission.js";
import type { DashboardComposeInput } from "../composition/dashboard/runtime-contracts.js";
import { processShutdownSignals, registerDashboardStopSignal } from "../composition/runtime-composition.js";
import {
  AutomaticShutdownBackupError, FINISH_SHUTDOWN_BACKUP, hasPendingShutdownBackup, readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup,
} from "../../storage/maintenance/shutdown-backup-launch.js";
import { RuntimeCustodyUncertainError } from "../../storage/maintenance/startup-person-stores.js";
import { applicationDataWorkspace, rebuildRuntimeIsolation, runtimeProfile } from "../config/runtime-isolation.js";
import { probePrimaryDisplayAsync } from "../host/primary-display.js";
import { dashboardStopCauses, installProcessCrashHandlers, workerExitCauses } from "./process-crash.js";
import { ignoreClosedStandardOutputs } from "../host/closed-terminal.js";

import {
  BACKEND_STOP_MS, clearStopMarker, reportIncompleteStop, SHUTDOWN_BACKUP_WAIT_MS, STOP_TIMEOUT_EXIT, WORKER_ORPHAN_EXIT_MS, workerExitCustodyUnproved,
} from "./stop-limit.js";
import { noteWorkspaceStop, stopMarker } from "./workspace-stop.js";
import { backendListening, finishBackup, prepareLayout, validateBundle } from "./startup-maintenance.js";

export type SecureEnvironmentEntrypoint = "cli" | "test-target-document-number";

export interface RuntimeLifetime {
  readonly lock: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  readonly parentSignal: AbortSignal;
  readonly copySignin?: DashboardComposeInput["copySignin"];
}

export interface SecureEnvironmentBootstrapDependencies {
  readonly installCrashHandlers?: typeof installProcessCrashHandlers;
  readonly assertEnvironment?: () => void;
  readonly runCli?: (admission: RuntimeAdmission, acceptDashboardAdmission: (() => void) | undefined, lifetime: RuntimeLifetime) => Promise<void>;
  readonly acquireLifetimeLock?: (port: number) => Promise<RuntimeLifetimeLock>;
  readonly receiveLifetimeLock?: typeof receiveRuntimeLifetimeLock;
  readonly runTestTargetDocumentNumberSmoke?: () => Promise<number>;
  readonly acquireAdmission?: (mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock) => RuntimeAdmission;
  readonly validateDashboardBundle?: (workspace: string) => void;
  readonly copySignin?: RuntimeLifetime["copySignin"];
  readonly prepareCopySignin?: (admission: RuntimeAdmission) => void;
  readonly exit?: (code: number) => never;
}

export function secureEnvironmentEntrypoint(
  selector: string | undefined,
): SecureEnvironmentEntrypoint {
  if (selector === "cli" || selector === "test-target-document-number") return selector;
  throw new Error(
    "secure environment entrypoint must be cli or test-target-document-number",
  );
}

export { SHUTDOWN_BACKUP_WAIT_MS, WORKER_ORPHAN_EXIT_MS };

export interface ShutdownBackupLockWait {
  readonly acquire: (port: number) => Promise<RuntimeLifetimeLock>;
  readonly backupPending: () => boolean;
  readonly backendListening: () => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly nowMs: () => number;
  readonly onWait: () => void;
}

export async function acquireLifetimeLockAfterShutdownBackup(port: number, wait: ShutdownBackupLockWait): Promise<RuntimeLifetimeLock> {
  const deadline = wait.nowMs() + SHUTDOWN_BACKUP_WAIT_MS;
  let announced = false;
  for (;;) {
    try { return await wait.acquire(port); }
    catch (error) {
      if (!(error instanceof RuntimeAlreadyRunningError) || wait.nowMs() >= deadline || !wait.backupPending() || await wait.backendListening()) throw error;
    }
    if (!announced) { announced = true; wait.onWait(); }
    await wait.sleep(1000);
  }
}

export async function completePendingShutdownBackup(deps: Readonly<{ read: () => ReadonlySet<string> | undefined; backup: (people: ReadonlySet<string>) => Promise<ReadonlySet<string>>;
  remove: () => void; write: (people: readonly string[]) => void; only?: ReadonlySet<string>; warn?: (error: unknown) => void }>): Promise<void> {
  try {
    const record = deps.read();
    if (record === undefined) return;
    const people = new Set([...record].filter(person => deps.only?.has(person) ?? true));
    if (people.size === 0) return;
    const settled = await deps.backup(people);
    if (settled.size === 0) return;
    const remaining = [...record].filter(person => !settled.has(person));
    if (remaining.length === 0) deps.remove(); else deps.write(remaining);
  } catch (error) { if (deps.warn === undefined || hasUnprovedSourceClosure(error)) throw error; deps.warn(error); }
}

type SettledHostFacts = Readonly<{ facts: HostConfigFacts }> | Readonly<{ error: unknown }>;

function hostConfigFactsOnce(eager: boolean): () => Promise<HostConfigFacts> {
  let pending: Promise<SettledHostFacts> | undefined;
  const settle = (): Promise<SettledHostFacts> => {
    pending ??= hostAwareResolutionEnvironmentAsync(() => probePrimaryDisplayAsync())
      .then(env => ({ facts: hostConfigFacts(env) }), (error: unknown) => ({ error }));
    return pending;
  };
  if (eager) void settle();
  return async () => {
    const settled = await settle();
    if ("error" in settled) throw settled.error instanceof Error ? settled.error : new Error("host-display-probe-failed", { cause: settled.error });
    return settled.facts;
  };
}

function validateLaunch(selector: string | undefined, entrypointArgs: readonly string[], dependencies: SecureEnvironmentBootstrapDependencies) {
  if (dependencies.copySignin !== undefined && (runtimeProfile === "production" || dependencies.copySignin.profile !== runtimeProfile
    || selector !== "cli" || entrypointArgs.length !== 1 || entrypointArgs[0] !== "dashboard")) throw new Error("copy-signin-profile-refused");
  if (selector === "cli" && entrypointArgs.length === 2 && entrypointArgs[0] === "dashboard" && entrypointArgs[1] === "--prod") {
    const workspace = fileURLToPath(new URL("../../../..", import.meta.url));
    (dependencies.validateDashboardBundle ?? validateBundle)(workspace);
  }
}

function acquireRoot(args: readonly string[], dependencies: SecureEnvironmentBootstrapDependencies, dashboard: boolean) {
  const [selector, ...entrypointArgs] = args;
  const acquire = dependencies.acquireLifetimeLock ?? acquireRuntimeLifetimeLock;
  return dashboard || selector === "cli" && entrypointArgs[0] === "storage" && entrypointArgs[1] === FINISH_SHUTDOWN_BACKUP
    ? acquireLifetimeLockAfterShutdownBackup(rebuildRuntimeIsolation.lockPort, { acquire, backupPending: () => hasPendingShutdownBackup(applicationDataWorkspace()),
      backendListening: () => backendListening(rebuildRuntimeIsolation.backendPort),
      sleep: ms => new Promise(done => setTimeout(done, ms)), nowMs: () => systemClock.nowMs(),
      onWait: () => { if (dashboard) process.stderr.write("[dashboard] finishing the last quit-time backup; starting when it is done.\n"); } })
    : acquire(rebuildRuntimeIsolation.lockPort);
}

async function runWorker(args: readonly string[], dependencies: SecureEnvironmentBootstrapDependencies,
  hostFacts: () => Promise<HostConfigFacts>, { controller, exit }: { controller: AbortController; exit: (code: number) => never }) {
  const lock = await (dependencies.receiveLifetimeLock ?? receiveRuntimeLifetimeLock)(rebuildRuntimeIsolation.lockPort, () => {
    controller.abort(new Error("runtime-parent-disconnected"));
    setTimeout(() => exit(1), WORKER_ORPHAN_EXIT_MS);
  });
  try { await runAdmittedEnvironmentBootstrap(args, dependencies, { lock, parentSignal: controller.signal }, hostFacts); }
  catch (error) {
    process.stderr.write(`${JSON.stringify({ code: "WORKER_EXIT_FAILED", causes: workerExitCauses(error) })}\n`);
    return exit(1);
  }
  return exit(typeof process.exitCode === "number" ? process.exitCode : 0);
}

function retainLifetime(error: unknown, workerExitFailed: boolean) {
  return workerExitFailed || error instanceof RuntimeCustodyUncertainError || hasUnprovedSourceClosure(error);
}

export async function runSecureEnvironmentBootstrap(
  input: readonly string[] = process.argv.slice(2),
  dependencies: SecureEnvironmentBootstrapDependencies = {},
): Promise<void> {
  const args = [...input];
  const [selector, ...entrypointArgs] = args;
  secureEnvironmentEntrypoint(selector);
  if (isMachineControlUpgrade(args)) {
    const { parseMachineControlFlags } = await import("../../transports/cli/storage-command.js");
    const refusal = parseMachineControlFlags(entrypointArgs.slice(2))?.refusal;
    if (refusal !== undefined) return writeStorageOutcome(refusal);
  }
  const dashboard = selector === "cli" && entrypointArgs[0] === "dashboard";
  const hostFacts = hostConfigFactsOnce(dashboard);
  validateLaunch(selector, entrypointArgs, dependencies);
  const controller = new AbortController();
  const exit = dependencies.exit ?? ((code: number): never => process.exit(code));
  const worker = selector === "cli" && entrypointArgs[0] === "worker";
  if (dashboard || worker) ignoreClosedStandardOutputs();
  if (worker) return runWorker(args, dependencies, hostFacts, { controller, exit });
  return runRoot(args, dependencies, hostFacts, { dashboard, controller, exit });
}

function writeStopNotice(message: string): void {
  process.stderr.write(`${message}\n`);
}

function dashboardStop(lock: RuntimeLifetimeLock, controller: AbortController, exit: (status: number) => never) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let marker: string | undefined;
  const begin = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      try { lock.terminateOwnedChildren(); }
      finally { exit(STOP_TIMEOUT_EXIT); }
    }, BACKEND_STOP_MS);
    marker = noteWorkspaceStop(applicationDataWorkspace(), writeStopNotice);
  };
  const dispose = processShutdownSignals(undefined).subscribe(() => {
    begin();
    controller.abort(new Error("dashboard-stop-requested"));
  });
  const unregister = registerDashboardStopSignal(controller.signal, begin);
  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      if (marker !== undefined) clearStopMarker(marker, writeStopNotice);
    }
    unregister();
    dispose();
  };
}

async function runRoot(args: readonly string[], dependencies: SecureEnvironmentBootstrapDependencies,
  hostFacts: () => Promise<HostConfigFacts>, { dashboard, controller, exit }: { dashboard: boolean; controller: AbortController; exit: (code: number) => never },
): Promise<void> {
  const lock = await acquireRoot(args, dependencies, dashboard);
  let retain = false;
  const stop = dashboard ? dashboardStop(lock, controller, exit) : undefined;
  try { await runAdmittedEnvironmentBootstrap(args, dependencies, { lock, parentSignal: controller.signal, copySignin: dependencies.copySignin }, hostFacts); }
  catch (error) {
    const workerExitFailed = workerExitCustodyUnproved(error);
    retain = retainLifetime(error, workerExitFailed);
    if (workerExitFailed) {
      const survivors = await lock.abandonUnexitedChildren(error);
      if (survivors.length > 0) {
        process.stderr.write(`${JSON.stringify({ code: "WORKER_EXIT_UNOBSERVED", survivors })}\n`);
        stop?.();
        return exit(1);
      }
    }
    if (dashboard && retain) {
      process.stderr.write(`${JSON.stringify({ code: "RUNTIME_CUSTODY_UNCERTAIN",
        causes: dashboardStopCauses(error) })}\n`);
      stop?.();
      return exit(1);
    }
    throw error;
  } finally {
    try {
      if (!retain) await lock.close();
      if (dashboard) await new Promise<void>(resolve => setImmediate(resolve));
    } finally { stop?.(); }
  }
}

function lifetimeReaders(lifetime: RuntimeLifetime) {
  const workerLifetime = (): WorkerRuntimeLifetimeLock => {
    if (!(lifetime.lock instanceof WorkerRuntimeLifetimeLock)) throw new Error("inherited-worker-lifetime-required");
    lifetime.lock.assertHeld();
    return lifetime.lock;
  };
  const rootLifetime = (): RuntimeLifetimeLock => {
    if (!(lifetime.lock instanceof RuntimeLifetimeLock)) throw new Error("exclusive-root-lifetime-required");
    lifetime.lock.assertHeld();
    return lifetime.lock;
  };
  return { workerLifetime, rootLifetime };
}

export async function initializeDashboard(workspace: string, rootLifetime: () => RuntimeLifetimeLock, hostFacts: () => Promise<HostConfigFacts>, stopping = false) {
  if (!stopping) reportIncompleteStop(stopMarker(workspace), writeStopNotice);
  const { initializeRegisteredPersonStores } = await import("../composition/startup-person-stores.js");
  await initializeRegisteredPersonStores(workspace, rootLifetime(), await hostFacts());
  const { backupRegisteredPeopleAtCleanShutdown } = await import("../composition/shutdown-backup.js");
  await completePendingShutdownBackup({ read: () => readPendingShutdownBackup(workspace), remove: () => { removePendingShutdownBackup(workspace); },
    write: remaining => { writePendingShutdownBackup(workspace, remaining); },
    backup: people => { process.stderr.write("[dashboard] finishing the last quit-time backup.\n"); return backupRegisteredPeopleAtCleanShutdown(workspace, rootLifetime(), systemClock, people); },
    warn: error => {
      if (process.platform === "win32" && error instanceof AutomaticShutdownBackupError) return error.reportWindowsFailure();
      process.stderr.write(`[dashboard] the last quit-time backup is unfinished: ${error instanceof Error ? error.message : String(error)}\n`);
    } });
}

function writeStorageOutcome({ output, exitCode }: Readonly<{ output: string; exitCode: number }>): void {
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  if (exitCode !== 0) process.exitCode = exitCode;
}

async function upgradeControl(workspace: string, rootLifetime: () => RuntimeLifetimeLock, entrypointArgs: readonly string[]) {
  const admission = entrypointArgs.includes("--plan")
    ? RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, rootLifetime(), { inspectOnly: true })
    : await RuntimeAdmission.issue.convertStoppedMachineControl(workspace, rootLifetime(), { convertPredecessor: true });
  let retainCustody = false;
    try {
      const { composeStorageCommand } = await import("../../transports/cli/storage-command.js");
      const outcome = await composeStorageCommand(rebuildRuntimeIsolation, entrypointArgs.slice(1), systemClock, { admission });
      process.stdout.write(outcome.output.endsWith("\n") ? outcome.output : `${outcome.output}\n`);
      if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) {
        retainCustody = true;
        throw retainAuthoritySourceClosure([error], { admission });
      }
      throw error;
    } finally {
      if (!retainCustody) admission.release();
    }
}

function admissionMode(bootDiagnostics: boolean, entrypoint: SecureEnvironmentEntrypoint, entrypointArgs: readonly string[]) {
  return bootDiagnostics || entrypoint === "cli" && entrypointArgs[0] === "storage"
    && !["doctor", "transactions", "help", "--help", "-h"].includes(entrypointArgs[1] ?? "")
    ? "exclusive" : "shared";
}

function isStorage(args: readonly string[], name: string) {
  return args[0] === "cli" && args[1] === "storage" && args[2] === name;
}

function isMachineControlUpgrade(args: readonly string[]) {
  return isStorage(args, "upgrade") && args.includes("--machine-control");
}

async function runAdmittedEnvironmentBootstrap(
  args: readonly string[], dependencies: SecureEnvironmentBootstrapDependencies, lifetime: RuntimeLifetime,
  hostFacts: () => Promise<HostConfigFacts>,
): Promise<void> {
  lifetime.parentSignal.throwIfAborted();
  const [selector, ...entrypointArgs] = args;
  const entrypoint = secureEnvironmentEntrypoint(selector);
  const repoRoot = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
  const workspace = lifetime.lock instanceof WorkerRuntimeLifetimeLock ? lifetime.lock.workspace : applicationDataWorkspace();
  const { workerLifetime, rootLifetime } = lifetimeReaders(lifetime);
  if (isStorage(args, FINISH_SHUTDOWN_BACKUP)) return finishBackup(workspace, entrypointArgs, rootLifetime, completePendingShutdownBackup);
  if (isMachineControlUpgrade(args) && entrypointArgs.includes("--plan")) return upgradeControl(workspace, rootLifetime, entrypointArgs);
  if (repoRoot !== workspace && dependencies.acquireAdmission === undefined && !(lifetime.lock instanceof WorkerRuntimeLifetimeLock)) {
    await prepareLayout(repoRoot, workspace, rootLifetime, hostFacts);
  }
  if (entrypoint === "cli" && entrypointArgs[0] === "dashboard" && dependencies.acquireAdmission === undefined) {
    await initializeDashboard(workspace, rootLifetime, hostFacts, lifetime.parentSignal.aborted);
  }
  if (isStorage(args, "cancel-queued-runs")) {
    const { runOfflineQueuedRunCancellation } = await import("../../storage/maintenance/cancel-queued-runs.js");
    const { report, json } = await runOfflineQueuedRunCancellation(profileBrowserClosure, workspace, entrypointArgs.slice(2), { lifetime: rootLifetime() });
    process.stdout.write(json ? `${JSON.stringify(report)}\n` : `storage queued runs: ${report.state}; ${String(report.runIds.length)} runs\n`);
    return;
  }
  const bootDiagnostics = isBootDiagnostics(entrypoint, entrypointArgs);
  if (bootDiagnostics) {
    const { parseDiagnosticArgs } = await import("../composition/explain-compose.js");
    parseDiagnosticArgs(entrypointArgs.slice(2));
  }
  if (isMachineControlUpgrade(args)) return upgradeControl(workspace, rootLifetime, entrypointArgs);
  return admitRunner({ bootDiagnostics, entrypoint, entrypointArgs, workspace, dependencies, lifetime, workerLifetime, rootLifetime });
}

async function admitRunner({ bootDiagnostics, entrypoint, entrypointArgs, workspace, dependencies, lifetime, workerLifetime, rootLifetime }:
  ReturnType<typeof lifetimeReaders> & { bootDiagnostics: boolean; entrypoint: SecureEnvironmentEntrypoint; entrypointArgs: string[];
    workspace: string; dependencies: SecureEnvironmentBootstrapDependencies; lifetime: RuntimeLifetime }) {
  const mode = admissionMode(bootDiagnostics, entrypoint, entrypointArgs);
  const admission = await (dependencies.acquireAdmission ?? ((requested) => entrypoint === "cli" && entrypointArgs[0] === "worker"
    ? RuntimeAdmission.issue.acquireWorker(workspace, workerLifetime()) : bootDiagnostics ? acquireExclusiveRuntimeAdmission(workspace, rootLifetime())
    : entrypoint === "cli" && entrypointArgs[0] === "dashboard" ? acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, requested, rootLifetime())
    : acquireEntrypointAdmission(workspace, requested, rootLifetime())))(mode, lifetime.lock);
  await dispatchAdmitted({ dependencies, lifetime, entrypoint, entrypointArgs, admission, bootDiagnostics });
}

function isBootDiagnostics(entrypoint: SecureEnvironmentEntrypoint, entrypointArgs: readonly string[]) {
  return entrypoint === "cli" && entrypointArgs[0] === "explain" && entrypointArgs[1] === "diagnostics" && entrypointArgs.includes("--boot");
}

function installCrashReporting(dependencies: SecureEnvironmentBootstrapDependencies, entrypoint: SecureEnvironmentEntrypoint,
  entrypointArgs: readonly string[], admission: RuntimeAdmission) {
  if (entrypoint === "cli" && (entrypointArgs[0] === "dashboard" || entrypointArgs[0] === "worker")) {
    (dependencies.installCrashHandlers ?? installProcessCrashHandlers)({ stateRoot: admission.stateRoot, processKind: entrypointArgs[0] });
  }
}

function prepareCopySignin(dependencies: SecureEnvironmentBootstrapDependencies, admission: RuntimeAdmission): void {
  if (dependencies.copySignin !== undefined) dependencies.prepareCopySignin?.(admission);
}

async function dispatchAdmitted({ dependencies, lifetime, entrypoint, entrypointArgs, admission, bootDiagnostics }: {
  dependencies: SecureEnvironmentBootstrapDependencies; lifetime: RuntimeLifetime; entrypoint: SecureEnvironmentEntrypoint;
  entrypointArgs: string[]; admission: RuntimeAdmission; bootDiagnostics: boolean;
}) {
  let shutdown: "release" | "retain" = "release";
  let dashboardOwnsAdmission = false;
  try {
    installCrashReporting(dependencies, entrypoint, entrypointArgs, admission);
    if (!bootDiagnostics && !(entrypoint === "cli" && (entrypointArgs[0] === "storage" || entrypointArgs[0] === "test-data"))) {
      (dependencies.assertEnvironment ?? (() => assertNoMigratedEnvironmentKeys()))();
    }
    if (entrypoint === "cli") {
      prepareCopySignin(dependencies, admission);
      process.argv.splice(1, process.argv.length - 1, fileURLToPath(new URL("../../../cli.ts", import.meta.url)), ...entrypointArgs);
      const runCli = dependencies.runCli ?? (await import("../../../cli.js")).runCli;
      await runCli(admission, () => {
        if (entrypointArgs[0] !== "dashboard" || dashboardOwnsAdmission) throw new Error("dashboard admission ownership unavailable");
        dashboardOwnsAdmission = true;
      }, lifetime);
      return;
    }
    process.argv.splice(1, process.argv.length - 1, fileURLToPath(new URL("../../../../scripts/verify/test-target-document-number.ts", import.meta.url)), ...entrypointArgs);
    const runTestTargetDocumentNumberSmoke = dependencies.runTestTargetDocumentNumberSmoke
      ?? (await import("../../../../scripts/verify/test-target-document-number.js")).runTestTargetDocumentNumberSmoke;
    process.exitCode = await runTestTargetDocumentNumberSmoke();
  } catch (error) {
    if (error instanceof RuntimeCustodyUncertainError) shutdown = "retain";
    else if (hasUnprovedSourceClosure(error)) {
      shutdown = "retain";
      const failure = retainAuthoritySourceClosure([error], { admission });
      throw failure;
    }
    throw error;
  } finally {
    if (shutdown === "release" && !dashboardOwnsAdmission) {
      admission.release();
    }
  }
}
