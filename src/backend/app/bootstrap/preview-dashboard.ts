import { fileURLToPath } from "node:url";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { PreviewRuntimeRefusedError, type PreviewRuntime } from "../../../models/config/define-runtime-isolation.js";
import { acquireRuntimeLifetimeLock, type RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "../../storage/admission/bootstrap-admission.js";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import { RuntimeCustodyUncertainError } from "../../storage/maintenance/startup-person-stores.js";
import { composeDashboardApplication } from "../composition/dashboard/compose.js";
import { parseDashboardCommandOptions, startRebuildRuntime } from "../composition/runtime-composition.js";
import { rebuildRuntimeIsolation } from "../config/runtime-isolation.js";

function claimPreviewStore(storeDirectory: string): () => void {
  const tracker = join(storeDirectory, ".tracker");
  const control = join(tracker, "control");
  const paths = [tracker, control, join(storeDirectory, rebuildRuntimeIsolation.stateRoot)];
  const pending = ["profile-publication.json", "account-deletion.json", "journal.json", "profile-control-upgrade.json", "restore-control-upgrade.json"];
  const lease = join(storeDirectory, ".preview-running");
  try {
    if (paths.some(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false)
      || pending.some(name => lstatSync(join(control, name), { throwIfNoEntry: false }) !== undefined)) {
      throw new Error("preview-store-has-unadmitted-layout-or-pending-maintenance");
    }
    mkdirSync(lease, { mode: 0o700 });
  } catch (cause) {
    throw new PreviewRuntimeRefusedError("storeDirectory", "requires an available store without pending maintenance", { cause });
  }
  return () => { rmdirSync(lease); };
}

export async function runPreviewDashboard(args: readonly string[], preview: PreviewRuntime): Promise<void> {
  const [selector, command, ...options] = args;
  if (selector !== "cli" || command !== "dashboard") {
    throw new PreviewRuntimeRefusedError("launch", "only the dashboard can use preview authority");
  }
  parseDashboardCommandOptions(options);
  const { backendPort, lockPort, frontendPort, storeDirectory } = preview;
  const isolation = Object.freeze({ ...rebuildRuntimeIsolation, backendPort, lockPort, frontendPort });
  const releaseStore = claimPreviewStore(storeDirectory);
  let lifetimeLock: RuntimeLifetimeLock | undefined;
  let retain = false;
  try {
    const lock = await acquireRuntimeLifetimeLock(lockPort);
    lifetimeLock = lock;
    await startRebuildRuntime({ args: [command, ...options], isolation, async dashboard(isolation, { frontend }) {
      const admission = acquireEntrypointAdmission(storeDirectory, "shared", lock);
      try {
        return await composeDashboardApplication({ admission, isolation, lifetimeLock: lock, frontend,
          repoRoot: fileURLToPath(new URL("../../../..", import.meta.url)), shutdownBackup: async () => {},
          workerProcess: { spawn() { throw new PreviewRuntimeRefusedError("launch", "preview cannot start a browser worker"); } } });
      } catch (error) {
        if (!(error instanceof RuntimeCustodyUncertainError) && !hasUnprovedSourceClosure(error)) admission.release();
        throw error;
      }
    } });
  } catch (error) {
    retain = error instanceof RuntimeCustodyUncertainError || hasUnprovedSourceClosure(error);
    throw error;
  } finally {
    if (!retain) { await lifetimeLock?.close(); releaseStore(); }
  }
}
