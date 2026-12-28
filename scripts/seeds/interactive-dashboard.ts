import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { installProcessCrashHandlers } from "../../src/backend/app/bootstrap/process-crash.js";
import { composeDashboardApplication } from "../../src/backend/app/composition/dashboard/compose.js";
import { startRebuildRuntime } from "../../src/backend/app/composition/runtime-composition.js";
import { initializeRegisteredPersonStores } from "../../src/backend/app/composition/startup-person-stores.js";
import { validateSeededLaunch } from "../../src/backend/app/config/launch-workspace.js";
import { rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { ignoreClosedStandardOutputs } from "../../src/backend/app/host/closed-terminal.js";
import { currentBuildId, PARENT_BUILD_ID_ENV } from "../../src/backend/runtime/build-id.js";
import { profileBrowserClosure } from "../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireDashboardEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { DASHBOARD_LAUNCH_NONCE_ENV } from "../../src/backend/transports/http/frontend-owner.js";
import { defineSeededLaunch } from "../../src/models/config/define-runtime-isolation.js";
import { SEEDED_LAUNCH_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { guardedEntry } from "./interactive-isolation.js";
import { refuseInteractiveRequest } from "./interactive-requests.js";
import { openInteractiveStore, refusedDuoSetup, simulatedPreflight } from "./interactive-seams.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function workerLaunch(lockPort: number) {
  return { command: process.execPath, cwd: repoRoot,
    environment: { ...workerBootstrapEnvironment(), [PARENT_BUILD_ID_ENV]: currentBuildId() },
    prefixArgs: [...guardedEntry(new URL("./interactive-worker.ts", import.meta.url)), String(lockPort)] };
}

async function runInteractiveDashboard(): Promise<void> {
  const launch = validateSeededLaunch(defineSeededLaunch(JSON.parse(process.env[SEEDED_LAUNCH_ENV] ?? "null")));
  const scenario = openInteractiveStore(launch.storeDirectory);
  mkdirSync(homedir(), { recursive: true, mode: 0o700 });
  const lifetimeLock = await RuntimeLifetimeLock.acquire(launch.lockPort);
  try {
    await initializeRegisteredPersonStores(launch.storeDirectory, lifetimeLock, { primaryDisplay: null }, systemClock);
    const admission = await acquireDashboardEntrypointAdmission(profileBrowserClosure, launch.storeDirectory, "shared", lifetimeLock);
    installProcessCrashHandlers({ stateRoot: admission.stateRoot, processKind: "dashboard" });
    await startRebuildRuntime({ isolation: rebuildRuntimeIsolation, args: ["dashboard"], dashboard: () => composeDashboardApplication({
      admission, lifetimeLock, isolation: rebuildRuntimeIsolation, repoRoot, clock: systemClock, frontend: "vite-dev",
      env: { [DASHBOARD_LAUNCH_NONCE_ENV]: process.env[DASHBOARD_LAUNCH_NONCE_ENV] },
      interactive: { scenario, refuse: refuseInteractiveRequest },
      backendPortOverride: launch.backendPort, frontendPortOverride: launch.frontendPort,
      onboardingDuo: refusedDuoSetup, preflightRunnerFactory: simulatedPreflight, shutdownBackup: async () => {},
      workerProcess: { launch: workerLaunch(lifetimeLock.port) },
    }) });
  } finally { await lifetimeLock.close(); }
}

ignoreClosedStandardOutputs();
await runInteractiveDashboard();
