import { serializeErrorCauses } from "../../../models/failures/error-origins.js";
import { fileURLToPath } from "node:url";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { acquireRuntimeLifetimeLock,receiveRuntimeLifetimeLock,RuntimeAlreadyRunningError,RuntimeLifetimeLock,WorkerRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from '../../storage/source-closure.js';

import { connect } from "node:net";
import { join,resolve } from "node:path";
import { z } from "zod";
import { establishHostPrimaryDisplayAsync, hostConfigFacts, type HostConfigFacts } from "../../../models/config/host-display.js";
import { assertNoMigratedEnvironmentKeys } from "../../../models/config/secrets.js";
import { systemClock } from "../../../rules/time/clock.js";
import { acquireExclusiveRuntimeAdmission,RuntimeAdmission } from "../../storage/admission/admission.js";
import { acquireDashboardEntrypointAdmission,acquireEntrypointAdmission } from "../../storage/admission/bootstrap-admission.js";
import { FixedLayoutRefusedError } from "../../storage/maintenance/fixed-layout.js";
import { assertDashboardBuildCurrent } from "../composition/dashboard/build-identity.js";
import type { DashboardComposeInput } from "../composition/dashboard/runtime-contracts.js";
import { registerDashboardStopSignal } from "../composition/runtime-composition.js";
import { FINISH_SHUTDOWN_BACKUP,hasPendingShutdownBackup,readPendingShutdownBackup,removePendingShutdownBackup,writePendingShutdownBackup } from "../../storage/maintenance/shutdown-backup-launch.js";
import { AutomaticPersonRepairRefusedError, RegisteredPersonUpgradeRefusedError, RuntimeCustodyUncertainError } from "../../storage/maintenance/startup-person-stores.js";
import { applicationDataWorkspace,rebuildRuntimeIsolation,runtimeProfile } from "../config/runtime-isolation.js";
import { probePrimaryDisplayAsync } from "../host/primary-display.js";
import { WORKER_GRACEFUL_STOP_TIMEOUT_MS, WorkerPoolError } from "../../runtime/workers/worker-pool.js";
import { installProcessCrashHandlers } from "./process-crash.js";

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
  readonly exit?: (code: number) => never;
}

export const WORKER_ORPHAN_EXIT_MS = WORKER_GRACEFUL_STOP_TIMEOUT_MS;

function workerExitCustodyUnproved(error: unknown, depth = 0): boolean {
  if (depth > 8 || typeof error !== "object" || error === null) return false;
  if (error instanceof WorkerPoolError && (error.code === "WORKER_EXIT_UNOBSERVED" || error.code === "WORKER_EXIT_SETTLEMENT_FAILED")) return true;
  const nested: unknown[] = [...(error instanceof AggregateError ? error.errors as unknown[] : []), ..."cause" in error ? [error.cause] : []];
  return nested.some(inner => workerExitCustodyUnproved(inner, depth + 1));
}

export function secureEnvironmentEntrypoint(
  selector: string | undefined,
): SecureEnvironmentEntrypoint {
  if (selector === "cli" || selector === "test-target-document-number") return selector;
  throw new Error(
    "secure environment entrypoint must be cli or test-target-document-number",
  );
}

export const SHUTDOWN_BACKUP_WAIT_MS = 600_000;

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
    const verified = await deps.backup(people);
    if (verified.size === 0) return;
    const remaining = [...record].filter(person => !verified.has(person));
    if (remaining.length === 0) deps.remove(); else deps.write(remaining);
  } catch (error) { if (deps.warn === undefined || hasUnprovedSourceClosure(error)) throw error; deps.warn(error); }
}

function backendListening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { resolve(false); });
  });
}

type SettledHostFacts = Readonly<{ facts: HostConfigFacts }> | Readonly<{ error: unknown }>;

function hostConfigFactsOnce(eager: boolean): () => Promise<HostConfigFacts> {
  let pending: Promise<SettledHostFacts> | undefined;
  const settle = (): Promise<SettledHostFacts> => {
    pending ??= establishHostPrimaryDisplayAsync(() => probePrimaryDisplayAsync(), process.env)
      .then(() => ({ facts: hostConfigFacts(process.env) }), (error: unknown) => ({ error }));
    return pending;
  };
  if (eager) void settle();
  return async () => {
    const settled = await settle();
    if ("error" in settled) throw settled.error instanceof Error ? settled.error : new Error("host-display-probe-failed", { cause: settled.error });
    return settled.facts;
  };
}

export async function runSecureEnvironmentBootstrap(
  args: readonly string[] = process.argv.slice(2),
  dependencies: SecureEnvironmentBootstrapDependencies = {},
): Promise<void> {
  const [selector, ...entrypointArgs] = args;
  secureEnvironmentEntrypoint(selector);
  const hostFacts = hostConfigFactsOnce(selector === "cli" && entrypointArgs[0] === "dashboard");
  if (dependencies.copySignin !== undefined && (runtimeProfile === "production" || dependencies.copySignin.profile !== runtimeProfile
    || selector !== "cli" || entrypointArgs.length !== 1 || entrypointArgs[0] !== "dashboard")) throw new Error("copy-signin-profile-refused");
  if (selector === "cli" && entrypointArgs.length === 2 && entrypointArgs[0] === "dashboard" && entrypointArgs[1] === "--prod") {
    const workspace = fileURLToPath(new URL("../../../..", import.meta.url));
    (dependencies.validateDashboardBundle ?? ((root: string) => {
      assertDashboardBuildCurrent({ distDir: join(root, "dist", "dashboard"), repoRoot: root });
    }))(workspace);
  }
  const controller = new AbortController();
  const exit = dependencies.exit ?? ((code: number): never => process.exit(code));
  if (selector === "cli" && entrypointArgs[0] === "worker") {
    const lock = await (dependencies.receiveLifetimeLock ?? receiveRuntimeLifetimeLock)(rebuildRuntimeIsolation.lockPort, () => {
      controller.abort(new Error("runtime-parent-disconnected"));
      setTimeout(() => exit(1), WORKER_ORPHAN_EXIT_MS);
    });
    try { await runAdmittedEnvironmentBootstrap(args, dependencies, { lock, parentSignal: controller.signal }, hostFacts); }
    catch (error) {
      process.stderr.write(`${JSON.stringify({ code: "WORKER_EXIT_FAILED", causes: serializeErrorCauses(error).map(({ name, code }) => ({ name, code })) })}\n`);
      return exit(1);
    }
    return exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  }
  const acquire = dependencies.acquireLifetimeLock ?? acquireRuntimeLifetimeLock;
  const dashboard = selector === "cli" && entrypointArgs[0] === "dashboard";
  const lock = dashboard || selector === "cli" && entrypointArgs[0] === "storage" && entrypointArgs[1] === FINISH_SHUTDOWN_BACKUP
    ? await acquireLifetimeLockAfterShutdownBackup(rebuildRuntimeIsolation.lockPort, { acquire, backupPending: () => hasPendingShutdownBackup(applicationDataWorkspace()),
      backendListening: () => backendListening(rebuildRuntimeIsolation.backendPort),
      sleep: ms => new Promise(done => setTimeout(done, ms)), nowMs: () => systemClock.nowMs(),
      onWait: () => { if (dashboard) process.stderr.write("[dashboard] finishing the last quit-time backup; starting when it is done.\n"); } })
    : await acquire(rebuildRuntimeIsolation.lockPort);
  let retain = false;
  const latchStop = (): void => { controller.abort(new Error("dashboard-stop-requested")); };
  if (dashboard) { process.on("SIGINT", latchStop); process.on("SIGTERM", latchStop); registerDashboardStopSignal(controller.signal); }
  try { await runAdmittedEnvironmentBootstrap(args, dependencies, { lock, parentSignal: controller.signal, copySignin: dependencies.copySignin }, hostFacts); }
  catch (error) {
    const workerExitFailed = workerExitCustodyUnproved(error);
    retain = workerExitFailed || error instanceof RuntimeCustodyUncertainError || hasUnprovedSourceClosure(error);
    if (workerExitFailed) {
      const survivors = await lock.abandonUnexitedChildren(error);
      if (survivors.length > 0) {
        process.stderr.write(`${JSON.stringify({ code: "WORKER_EXIT_UNOBSERVED", survivors })}\n`);
        return exit(1);
      }
    }
    if (dashboard && retain) {
      process.stderr.write(`${JSON.stringify({ code: "RUNTIME_CUSTODY_UNCERTAIN",
        causes: serializeErrorCauses(error).map(({ name, code }) => ({ name, code })) })}\n`);
      return exit(1);
    }
    throw error;
  } finally {
    try {
      if (!retain) await lock.close();
      if (dashboard) await new Promise<void>(resolve => setImmediate(resolve));
    } finally { process.removeListener("SIGINT", latchStop); process.removeListener("SIGTERM", latchStop); }
  }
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
  if (entrypoint === "cli" && entrypointArgs[0] === "storage" && entrypointArgs[1] === FINISH_SHUTDOWN_BACKUP) {
    const [target, ...people] = entrypointArgs.slice(2);
    if (target !== workspace) throw new Error("shutdown-backup-workspace-mismatch");
    const { backupRegisteredPeopleAtCleanShutdown } = await import("../composition/shutdown-backup.js");
    const only = new Set(z.array(z.uuid()).min(1).parse(people));
    await completePendingShutdownBackup({ read: () => readPendingShutdownBackup(workspace), only, remove: () => { removePendingShutdownBackup(workspace); },
      write: remaining => { writePendingShutdownBackup(workspace, remaining); },
      backup: people => backupRegisteredPeopleAtCleanShutdown(workspace, rootLifetime(), systemClock, people) });
    return;
  }
  if (repoRoot !== workspace && dependencies.acquireAdmission === undefined && !(lifetime.lock instanceof WorkerRuntimeLifetimeLock)) {
    const { sweepLeakedReadonlyAuthorityCopies } = await import("../../storage/sqlite/readonly-authority-snapshot.js");
    sweepLeakedReadonlyAuthorityCopies();
    const { prepareApplicationDataWorkspace } = await import("../composition/startup-person-stores.js");
    try { await prepareApplicationDataWorkspace(repoRoot, workspace, rootLifetime(), await hostFacts()); }
    catch (error) {
      if (error instanceof RegisteredPersonUpgradeRefusedError || error instanceof AutomaticPersonRepairRefusedError) throw error;
      throw new FixedLayoutRefusedError(error);
    }
  }
  if (entrypoint === "cli" && entrypointArgs[0] === "dashboard" && dependencies.acquireAdmission === undefined) {
    const { initializeRegisteredPersonStores } = await import("../composition/startup-person-stores.js");
    await initializeRegisteredPersonStores(workspace, rootLifetime(), await hostFacts());
    const { backupRegisteredPeopleAtCleanShutdown } = await import("../composition/shutdown-backup.js");
    await completePendingShutdownBackup({ read: () => readPendingShutdownBackup(workspace), remove: () => { removePendingShutdownBackup(workspace); },
      write: remaining => { writePendingShutdownBackup(workspace, remaining); },
      backup: people => { process.stderr.write("[dashboard] finishing the last quit-time backup.\n"); return backupRegisteredPeopleAtCleanShutdown(workspace, rootLifetime(), systemClock, people); },
      warn: error => { process.stderr.write(`[dashboard] the last quit-time backup is unfinished: ${error instanceof Error ? error.message : String(error)}\n`); } });
  }
  if (entrypoint === "cli" && entrypointArgs[0] === "storage" && entrypointArgs[1] === "cancel-queued-runs") {
    const { runOfflineQueuedRunCancellation } = await import("../../storage/maintenance/cancel-queued-runs.js");
    const { report, json } = await runOfflineQueuedRunCancellation(profileBrowserClosure, workspace, entrypointArgs.slice(2), rootLifetime());
    process.stdout.write(json ? `${JSON.stringify(report)}\n` : `storage queued runs: ${report.state}; ${String(report.runIds.length)} runs\n`);
    return;
  }
  const bootDiagnostics = entrypoint === "cli" && entrypointArgs[0] === "explain" && entrypointArgs[1] === "diagnostics" && entrypointArgs.includes("--boot");
  if (bootDiagnostics) {
    const { parseDiagnosticArgs } = await import("../composition/explain-compose.js");
    parseDiagnosticArgs(entrypointArgs.slice(2));
  }
  const storageCommand = entrypoint === "cli" && entrypointArgs[0] === "storage" ? entrypointArgs[1] : undefined;
  const machineControlMaintenance = storageCommand === "upgrade" && entrypointArgs.includes("--machine-control");
  if (machineControlMaintenance) {
    const admission = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, rootLifetime());
    let retainCustody = false;
    try {
      const { composeStorageCommand } = await import("../../transports/cli/storage-command.js");
      const outcome = await composeStorageCommand(rebuildRuntimeIsolation, entrypointArgs.slice(1), systemClock, workspace, admission);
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
    return;
  }
  const mode = bootDiagnostics || entrypoint === "cli" && entrypointArgs[0] === "storage"
    && !["doctor", "transactions", "help", "--help", "-h"].includes(entrypointArgs[1] ?? "")
    ? "exclusive" : "shared";
  const admission = await (dependencies.acquireAdmission ?? ((requested) => entrypoint === "cli" && entrypointArgs[0] === "worker"
    ? RuntimeAdmission.issue.acquireWorker(workspace, workerLifetime()) : bootDiagnostics ? acquireExclusiveRuntimeAdmission(workspace, rootLifetime())
    : entrypoint === "cli" && entrypointArgs[0] === "dashboard" ? acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, requested, rootLifetime())
    : acquireEntrypointAdmission(workspace, requested, rootLifetime())))(mode, lifetime.lock);
  let shutdown: "release" | "retain" = "release";
  let dashboardOwnsAdmission = false;
  try {
  if (entrypoint === "cli" && (entrypointArgs[0] === "dashboard" || entrypointArgs[0] === "worker")) {
    (dependencies.installCrashHandlers ?? installProcessCrashHandlers)({ stateRoot: admission.stateRoot, processKind: entrypointArgs[0] });
  }
  if (!bootDiagnostics && !(entrypoint === "cli" && (entrypointArgs[0] === "storage" || entrypointArgs[0] === "test-data"))) {
    (dependencies.assertEnvironment ?? (() => assertNoMigratedEnvironmentKeys()))();

  }

  if (entrypoint === "cli") {
    process.argv.splice(
      1,
      process.argv.length - 1,
      fileURLToPath(new URL("../../../cli.ts", import.meta.url)),
      ...entrypointArgs,
    );
    const runCli = dependencies.runCli ?? (await import("../../../cli.js")).runCli;
    await runCli(admission, () => {
      if (entrypointArgs[0] !== "dashboard" || dashboardOwnsAdmission) throw new Error("dashboard admission ownership unavailable");
      dashboardOwnsAdmission = true;
    }, lifetime);
    return;
  }

  process.argv.splice(
    1,
    process.argv.length - 1,
    fileURLToPath(new URL("../../../../scripts/verify/test-target-document-number.ts", import.meta.url)),
    ...entrypointArgs,
  );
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
