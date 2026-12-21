import { join } from "node:path";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { listDryRunScenarioWorkflows, loadDryRunScenarioManifest } from "../../src/backend/app/dry-run/manifests.js";
import { composeTestDataCommand } from "../../src/backend/app/test-data/compose.js";
import { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import type { RuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { assertReleaseWorkspaceEligible } from "../../src/backend/storage/admission/release-control.js";
import { fileStatus } from "../../src/backend/storage/file-identity.js";
import { PERSON_LOOKUP_CANARY } from "../../src/models/config/test-data.js";
import { parseDryRunScenarioManifest } from "../../src/models/trust/dry-run-scenario.js";

async function loadManifests() {
  return Promise.all(listDryRunScenarioWorkflows().map(async workflow =>
    parseDryRunScenarioManifest(await loadDryRunScenarioManifest(workflow))));
}

function assertEligibleWorkspace(admission: RuntimeAdmission): void {
  if (admission.machine.requiresFlatStoreMigration()) throw new Error("Person Lookup workspace conversion is incomplete.");
  assertReleaseWorkspaceEligible(admission.readProfileRegistry(), admission.machine.readProfileOperations());
}

export async function checkPersonLookupCanaryUnderReleaseLock(lifetime: RuntimeLifetimeLock, checkout: string) {
  lifetime.assertHeld();
  const workspace = applicationDataWorkspace();
  const existing = fileStatus(join(workspace, ".tracker", "control", "installation.json"), true) !== undefined;
  if (existing) {
    const stopped = await RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime, { convertPredecessor: true });
    try { assertEligibleWorkspace(stopped); }
    finally { stopped.release(); }
  }
  const admission = acquireEntrypointAdmission(workspace, "shared", lifetime);
  const { testSubject, workflowId } = PERSON_LOOKUP_CANARY;
  const args = ["check", "--json", "--subject", testSubject, "--workflow", workflowId];
  try {
    if (!existing) assertEligibleWorkspace(admission);
    return await composeTestDataCommand(admission, rebuildRuntimeIsolation, args, { repoRoot: checkout, dependencies: { loadManifests } });
  }
  finally { admission.release(); }
}
