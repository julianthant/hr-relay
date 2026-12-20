import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "./backend/app/config/runtime-isolation.js";
import {
  registerDashboardComposer,
  registerExplainComposer,
  registerOcrComposer,
  registerStorageComposer,
  registerTestDataComposer,
  registerWorkerComposer,
  startRebuildRuntime,
} from "./backend/app/composition/runtime-composition.js";
import { createProfileSettingsProcesses } from "./backend/app/composition/dashboard/profile-settings-processes.js";
import { listDryRunScenarioWorkflows, loadDryRunScenarioManifest } from "./backend/app/dry-run/manifests.js";
import { parseDryRunScenarioManifest } from "./models/trust/dry-run-scenario.js";
import { composeTestDataCommand } from "./backend/app/test-data/compose.js";
import { composeOcrCommand } from "./backend/transports/cli/ocr.js";
import { composeTransactionExportCommand } from "./backend/transports/cli/transactions.js";
import { detachedShutdownBackup } from "./backend/app/composition/shutdown-backup.js";
import { composeStorageCommand } from "./backend/transports/cli/storage-command.js";
import { productionWorkerLaunch } from "./backend/app/composition/dashboard/worker-process.js";
import { fileStatus } from "./backend/storage/file-identity.js";
import { RuntimeAdmission } from "./backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "./backend/storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "./backend/storage/admission/bootstrap-admission.js";
import type { RuntimeLifetime } from "./backend/app/bootstrap/secure-env-bootstrap.js";
import { PERSON_LOOKUP_CANARY } from "./models/config/test-data.js";

const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

function composeCliTestData(admission: RuntimeAdmission, isolation: typeof rebuildRuntimeIsolation, args: readonly string[], repoRoot: string) {
  const dependencies = {
    loadManifests: async () => Promise.all(listDryRunScenarioWorkflows().map(async workflow =>
      parseDryRunScenarioManifest(await loadDryRunScenarioManifest(workflow)))),
  };
  return composeTestDataCommand(admission, isolation, args, { repoRoot, dependencies });
}

export async function checkPersonLookupCanaryUnderReleaseLock(lifetime: RuntimeLifetimeLock, checkout: string) {
  lifetime.assertHeld();
  const workspace = applicationDataWorkspace();
  if (fileStatus(join(workspace, ".tracker", "control", "installation.json"), true) !== undefined) {
    RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
  }
  const admission = acquireEntrypointAdmission(workspace, "shared", lifetime);
  const { testSubject, workflowId } = PERSON_LOOKUP_CANARY;
  try { return await composeCliTestData(admission, rebuildRuntimeIsolation, ["check", "--json", "--subject", testSubject, "--workflow", workflowId], checkout); }
  finally { admission.release(); }
}

export async function runCli(admission: RuntimeAdmission, acceptDashboardAdmission: (() => void) | undefined, lifetime: RuntimeLifetime): Promise<void> {
  admission.assertLive();
  if (process.argv[2] === "storage" && process.argv[3] === "transactions") {
    process.stdout.write(composeTransactionExportCommand(admission, process.argv.slice(4)));
    return;
  }
  registerDashboardComposer(async (runtimeIsolation, options) => {
    if (!(lifetime.lock instanceof RuntimeLifetimeLock)) throw new Error("dashboard-runtime-lifetime-lock-required");
    const { composeDashboardApplication } = await import("./backend/app/composition/dashboard/compose.js");
    const application = await composeDashboardApplication({ admission, isolation: runtimeIsolation, repoRoot: REPOSITORY_ROOT, frontend: options.frontend,
      lifetimeLock: lifetime.lock, copySignin: lifetime.copySignin, profileSettingsProcesses: createProfileSettingsProcesses,
      shutdownBackup: detachedShutdownBackup(productionWorkerLaunch(REPOSITORY_ROOT, undefined, options.frontend === "vite-dev")) });
    acceptDashboardAdmission?.();
    return application;
  });
  registerTestDataComposer((runtimeIsolation, args) => composeCliTestData(admission, runtimeIsolation, args, REPOSITORY_ROOT));
  registerWorkerComposer(async (runtimeIsolation, args) => {
    const { composeWorkerRuntime } = await import("./backend/app/composition/worker-compose.js");
    const report = await composeWorkerRuntime({ admission, isolation: runtimeIsolation, repoRoot: REPOSITORY_ROOT, args,
      lifetimeLock: lifetime.lock, stopSignal: lifetime.parentSignal });
    if (report.closure === "unproved") process.exitCode = 1;
    return report;
  });
  if (process.argv[2] === "explain") {
    const { composeExplainRuntime } = await import("./backend/app/composition/explain-compose.js");
    registerExplainComposer((runtimeIsolation, args) => composeExplainRuntime({ admission, isolation: runtimeIsolation, args }));
  }
  registerOcrComposer((args) => composeOcrCommand({ args }));
  registerStorageComposer((runtimeIsolation, args) => composeStorageCommand(runtimeIsolation, args, undefined, { admission }));
  await startRebuildRuntime({ isolation: rebuildRuntimeIsolation });
}
