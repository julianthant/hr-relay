import type { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";

import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { hostConfigFacts, type HostConfigFacts } from "../../../models/config/host-display.js";
import { hostAwareResolutionEnvironmentAsync } from "../../../models/config/secrets.js";
import { probePrimaryDisplayAsync } from "../host/primary-display.js";
import { systemClock } from "../../../rules/time/clock.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { RuntimeAdmission } from "../../storage/admission/admission.js";
import { rebuildRuntimeIsolation } from "../config/runtime-isolation.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { assertShutdownMarkersCurrent, upgradeShutdownMarkers } from "../../storage/maintenance/shutdown-markers.js";
import { FixedLayoutRefusedError } from "../../storage/maintenance/fixed-layout.js";
import { assertDashboardBuildCurrent } from "../composition/dashboard/build-identity.js";
import { readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../storage/maintenance/shutdown-backup-launch.js";
import { AutomaticPersonRepairRefusedError, isAccountDeletionRefusal, RegisteredPersonUpgradeRefusedError } from "../../storage/maintenance/startup-person-stores.js";

export function backendListening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { resolve(false); });
  });
}

export function validateBundle(root: string) {
  assertDashboardBuildCurrent({ distDir: join(root, "dist", "dashboard"), repoRoot: root });
}

type Root = () => RuntimeLifetimeLock;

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
  } catch (error) {
    if (deps.warn === undefined || hasUnprovedSourceClosure(error)) throw error;
    deps.warn(error);
  }
}

export async function finishBackup(workspace: string, entrypointArgs: readonly string[], rootLifetime: Root, complete: typeof completePendingShutdownBackup) {
  const [target, ...people] = entrypointArgs.slice(2);
  if (target !== workspace) throw new Error("shutdown-backup-workspace-mismatch");
  const { backupRegisteredPeopleAtCleanShutdown } = await import("../composition/shutdown-backup.js");
  const only = new Set(z.array(z.uuid()).min(1).parse(people));
  await complete({ read: () => readPendingShutdownBackup(workspace), only, remove: () => { removePendingShutdownBackup(workspace); },
    write: remaining => { writePendingShutdownBackup(workspace, remaining); },
    backup: people => backupRegisteredPeopleAtCleanShutdown(workspace, rootLifetime(), systemClock, people) });
}

export async function prepareLayout(repoRoot: string, workspace: string, rootLifetime: Root, hostFacts: () => Promise<HostConfigFacts>) {
  const { sweepLeakedReadonlyAuthorityCopies } = await import("../../storage/sqlite/readonly-authority-snapshot.js");
  sweepLeakedReadonlyAuthorityCopies();
  const { prepareApplicationDataWorkspace } = await import("../composition/startup-person-stores.js");
  try { await prepareApplicationDataWorkspace(repoRoot, workspace, rootLifetime(), { hostFacts: await hostFacts() }); }
  catch (error) {
    if (error instanceof RegisteredPersonUpgradeRefusedError || error instanceof AutomaticPersonRepairRefusedError || isAccountDeletionRefusal(error)) throw error;
    throw new FixedLayoutRefusedError(error);
  }
}

export function parseShutdownMarkerUpgrade(args: readonly string[]): boolean {
  const flags = ["--shutdown-markers", "--confirm-backend-and-launchers-stopped"];
  if (!flags.some(flag => args.includes(flag))) return false;
  if (args.length !== 5 || args[0] !== "cli" || args[1] !== "storage" || args[2] !== "upgrade"
    || !flags.every(flag => args.slice(3).includes(flag))) {
    throw new Error("shutdown-marker-upgrade-arguments: Stop the backend and every launcher for this profile, then run storage upgrade --shutdown-markers --confirm-backend-and-launchers-stopped from that profile.");
  }
  return true;
}

export function upgradeStoppedShutdownMarkers(workspace: string, lifetime: RuntimeLifetimeLock, publishersConfirmedStopped: boolean): void {
  if (!publishersConfirmedStopped) throw new Error("shutdown-marker-publishers-unconfirmed");
  const operation = lifetime.beginOfflineMaintenance(workspace);
  let custody: "release" | "retain" = "release";
  try {
    upgradeShutdownMarkers({ operation, assertPublishersClosed: () => {
      if (!publishersConfirmedStopped) throw new Error("shutdown-marker-publishers-unconfirmed");
      lifetime.assertOfflineMaintenance(operation, workspace);
    } });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      custody = "retain";
      lifetime.retainSourceClosure(error);
      throw retainAuthoritySourceClosure([error], { restore: operation });
    }
    throw error;
  } finally { if (custody === "release") operation.release(); }
}

export function assertShutdownMarkerLayoutPreparation(repoRoot: string, workspace: string, publishersConfirmedStopped: boolean): void {
  for (const root of new Set([repoRoot, workspace])) {
    if (!publishersConfirmedStopped) {
      assertShutdownMarkersCurrent(root);
      continue;
    }
    const data = join(root, rebuildRuntimeIsolation.stateRoot);
    const flat = [join(data, "state.db"), join(root, ".tracker", "control", "flat-start-clean.json")]
      .some(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
    const debt = ["shutdown-backup.pending.json", "shutdown-backup.pending.json.stage", "stop-incomplete"]
      .some(name => lstatSync(join(data, name), { throwIfNoEntry: false }) !== undefined);
    if (flat && debt) throw new Error("shutdown-marker-flat-debt-retained: Keep this profile stopped; mixed flat authority and shutdown debt require offline inspection before cleanup.");
  }
}

export async function upgradeShutdownMarkerCommand(workspace: string, lifetime: RuntimeLifetimeLock, publishersConfirmedStopped: boolean): Promise<void> {
  if (!publishersConfirmedStopped) throw new Error("shutdown-marker-publishers-unconfirmed");
  assertShutdownMarkerLayoutPreparation(workspace, workspace, publishersConfirmedStopped);
  const { withStoppedMachineStorage } = await import("../composition/storage-compose.js");
  await withStoppedMachineStorage(workspace, lifetime, async machine => {
    if (machine.machine.requiresFlatStoreMigration()) await machine.stopped.startCleanFlatStore(profileBrowserClosure);
  });
  upgradeStoppedShutdownMarkers(workspace, lifetime, publishersConfirmedStopped);
}

export async function upgradeControl(workspace: string, rootLifetime: () => RuntimeLifetimeLock, entrypointArgs: readonly string[]) {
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

type SettledHostFacts = Readonly<{ facts: HostConfigFacts }> | Readonly<{ error: unknown }>;

export function hostConfigFactsOnce(eager: boolean): () => Promise<HostConfigFacts> {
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
