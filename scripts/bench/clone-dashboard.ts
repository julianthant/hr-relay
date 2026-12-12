import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { z } from "zod";
import type { SecureEnvironmentBootstrapDependencies } from "../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import type { ShutdownBackup } from "../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { refuseBenchKeychainWrites } from "./profile-clone.js";
import { SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";

export const CloneDashboardReadySchema = z.object({
  type: z.literal("hrauto-dashboard-ready"),
  port: z.int().min(1).max(65535),
});

export async function serveCloneDashboard(workspace: string, options: { shutdownBackup?: ShutdownBackup; lockPort?: number } = {}): Promise<void> {
  const { lockPort = 0 } = options;
  const send = process.send?.bind(process);
  const seeded = basename(workspace).startsWith(SEEDED_STORE_PREFIX);
  if (send === undefined || dirname(workspace) !== realpathSync(tmpdir())
    || !(seeded || basename(workspace).startsWith("relay-bench-run-")) || realpathSync(workspace) !== workspace) {
    throw new Error("bench-dashboard-clone-required");
  }
  const { captureBuildId } = await import("../../src/backend/runtime/build-id.js");
  captureBuildId();
  const [{ disposableProfileWorkspace, copySigninFixtureWorkspace }, { runSecureEnvironmentBootstrap }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"), import("../../src/backend/app/bootstrap/secure-env-bootstrap.js"),
  ]);
  const bound = seeded ? disposableProfileWorkspace === undefined && copySigninFixtureWorkspace() === workspace : disposableProfileWorkspace === workspace;
  if (!bound) throw new Error("bench-dashboard-clone-binding-unproved");
  await refuseBenchKeychainWrites();
  try {
    await runSecureEnvironmentBootstrap(["cli", "dashboard", "--prod"], {
      acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(lockPort),
      runCli: cloneDashboardCli(send, options.shutdownBackup),
    });
  } finally { if (process.connected) process.disconnect?.(); }
}

function cloneDashboardCli(send: NonNullable<typeof process.send>, shutdownBackup: ShutdownBackup | undefined): NonNullable<SecureEnvironmentBootstrapDependencies["runCli"]> {
  return async (admission, accept, { lock, parentSignal }) => {
    if (!(lock instanceof RuntimeLifetimeLock) || accept === undefined) throw new Error("bench-dashboard-admission-unproved");
    const [{ rebuildRuntimeIsolation }, { startRebuildRuntime }, { composeDashboardApplication }, { createProfileSettingsProcesses }] = await Promise.all([
      import("../../src/backend/app/config/runtime-isolation.js"), import("../../src/backend/app/composition/runtime-composition.js"),
      import("../../src/backend/app/composition/dashboard/compose.js"), import("../../src/backend/app/composition/dashboard/profile-settings-processes.js"),
    ]);
    const unexpectedWorker = new AbortController();
    let port: number | undefined;
    await startRebuildRuntime({
      isolation: rebuildRuntimeIsolation, stopSignal: AbortSignal.any([parentSignal, unexpectedWorker.signal]),
      async dashboard(isolation, options) {
        const application = await composeDashboardApplication({
          admission, isolation, backendPortOverride: 0, frontend: options.frontend,
          lifetimeLock: lock, profileSettingsProcesses: createProfileSettingsProcesses, ...(shutdownBackup === undefined ? {} : { shutdownBackup }),
          workerProcess: { spawn() {
            const error = new Error("bench-dashboard-workflow-start-refused");
            unexpectedWorker.abort(error);
            throw error;
          } },
        });
        port = application.port;
        accept();
        return application;
      },
      dashboardReady: () => new Promise<void>((resolve, reject) => {
        send(CloneDashboardReadySchema.parse({ type: "hrauto-dashboard-ready", port }), (error: Error | null) => {
          if (error === null) resolve();
          else reject(error);
        });
      }),
    });
    unexpectedWorker.signal.throwIfAborted();
  };
}
