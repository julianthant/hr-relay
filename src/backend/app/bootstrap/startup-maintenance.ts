import type { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";

import { connect } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { hostAwareResolutionEnvironmentAsync } from "../../../models/config/secrets.js";
import { probePrimaryDisplayAsync } from "../host/primary-display.js";
import { hostConfigFacts, type HostConfigFacts } from "../../../models/config/host-display.js";
import { systemClock } from "../../../rules/time/clock.js";
import { FixedLayoutRefusedError } from "../../storage/maintenance/fixed-layout.js";
import { assertDashboardBuildCurrent } from "../composition/dashboard/build-identity.js";
import { readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } from "../../storage/maintenance/shutdown-backup-launch.js";
import { AutomaticPersonRepairRefusedError, isAccountDeletionRefusal, RegisteredPersonUpgradeRefusedError } from "../../storage/maintenance/startup-person-stores.js";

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

export async function finishBackup(workspace: string, entrypointArgs: readonly string[], rootLifetime: Root, completePendingShutdownBackup: typeof import("./secure-env-bootstrap.js").completePendingShutdownBackup) {
  const [target, ...people] = entrypointArgs.slice(2);
  if (target !== workspace) throw new Error("shutdown-backup-workspace-mismatch");
  const { backupRegisteredPeopleAtCleanShutdown } = await import("../composition/shutdown-backup.js");
  const only = new Set(z.array(z.uuid()).min(1).parse(people));
  await completePendingShutdownBackup({ read: () => readPendingShutdownBackup(workspace), only, remove: () => { removePendingShutdownBackup(workspace); },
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
