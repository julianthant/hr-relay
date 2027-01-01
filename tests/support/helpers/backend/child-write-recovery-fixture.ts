import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/settings.js";
import { createWorkflowDescriptorRegistry } from "../../../../src/workflows/registry.js";
import {
  childCrashWrite, childPreviewPrerequisiteRoot, childPrerequisiteModules, childPrerequisiteRoot, childGateResumeRoot,
  childPreviewDispatchRoot, childPreviewEmptyRoot, childPreviewNestedRoot, childReadPreviewRoot, childUnsupportedPreviewRoot, childUnsupportedPreviewTarget,
  childWriteRecoveryRoot as root, parallelChildWriteRecoveryRoot, receiptChildWriteRecoveryRoot as receiptRoot,
} from "../../fixtures/child-execution-write-workflow.js";
import { receiptWriteDescriptor } from "../../fixtures/cancelled-save.js";
import { plan1Leaf } from "../../fixtures/plan1-operation-workflows.js";
import { testRunLifecycle } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_EID } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import { buildWriteFixtureRegistry, createWriteFixtureWorld, writeFixtureSessions } from "../../fixtures/write-sequencer-fixtures.js";
import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import { createCredentialStore } from "../synthetic-storage-admission.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import type { createRunExecutorTestWorld } from "./run-executor-world.js";

const fixtureRoots = {
  single: root,
  receipt: receiptRoot,
  prerequisites: childPrerequisiteRoot,
  parallel: parallelChildWriteRecoveryRoot,
  "read-preview": childReadPreviewRoot,
  "unsupported-preview": childUnsupportedPreviewRoot,
  "gate-resume": childGateResumeRoot,
  "delegated-prerequisite": childPreviewPrerequisiteRoot,
  "dispatch-preview": childPreviewDispatchRoot,
  "empty-preview": childPreviewEmptyRoot,
  "nested-preview": childPreviewNestedRoot,
};

export async function childWriteRecoveryPlanningFixture<Profile extends BoundProfileStorageFixture>(
  world: ReturnType<typeof createRunExecutorTestWorld<Profile>>,
  mode: keyof typeof fixtureRoots = "single",
  dryRun = false,
) {
  const selectedRoot = fixtureRoots[mode];
  const parallel = mode === "parallel";
  const withReads = ["prerequisites", "read-preview", "unsupported-preview", "gate-resume"].includes(mode);
  const delegatedPrerequisite = ["delegated-prerequisite", "dispatch-preview", "empty-preview", "nested-preview"].includes(mode);
  const driver = createWriteFixtureWorld();
  const graph = withReads || parallel || delegatedPrerequisite ? childPrerequisiteModules(driver) : undefined;
  if (parallel && dryRun) {
    createWorkflowDescriptorRegistry([selectedRoot.descriptor], [plan1Leaf.descriptor, childCrashWrite.descriptor]);
  }
  if (delegatedPrerequisite) {
    createWorkflowDescriptorRegistry([selectedRoot.descriptor], [childCrashWrite.descriptor,
      ...(mode === "nested-preview" ? [childPreviewPrerequisiteRoot.descriptor] : [])]);
  }
  if (mode === "unsupported-preview") {
    createWorkflowDescriptorRegistry([selectedRoot.descriptor], [childUnsupportedPreviewTarget.descriptor]);
  }
  const stores = graph?.stores ?? buildWriteFixtureRegistry(driver);
  const h = await world.executorHarness({ descriptor: selectedRoot.descriptor, stores, sessions: writeFixtureSessions(driver) });
  const { database, clock, stateRoot, path } = h.authority;
  const patch = { "actor.label": { set: "Synthetic operator" } } as const;
  assert.equal(executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID },
    settings: createSettingsApplicationExecutor(settings => resolveConfigWithProvenance(settings, hostConfigFacts({}), clock),
      createCredentialStore({ stateRoot })) }, { commandId: randomUUID(), family: "settings", type: "apply-settings", source: "settings-surface",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }).state, "applied");
  const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores, authority: database,
    sessions: h.manager, emitter: h.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: h.deps.log });
  const resolve = (workflow: string) => graph === undefined
      ? standaloneDescriptor(workflow, mode === "receipt")
      : workflow === selectedRoot.descriptor.id ? selectedRoot.descriptor
      : mode === "nested-preview" && workflow === childPreviewPrerequisiteRoot.descriptor.id ? childPreviewPrerequisiteRoot.descriptor
      : (parallel || delegatedPrerequisite) && workflow === childCrashWrite.descriptor.id ? childCrashWrite.descriptor
      : graph.modules.find(module => module.descriptor.id === workflow)?.descriptor;
  const execution = canonicalChildExecution({ ...h.deps, writeSequencer: sequencer }, database, path, resolve);
  return { ...h.authority, sessions: h.manager, driver, execution, resolve, descriptor: selectedRoot.descriptor, input: startInput(mode, withReads) };
}

export async function childWriteRecoveryFixture<Profile extends BoundProfileStorageFixture>(
  world: ReturnType<typeof createRunExecutorTestWorld<Profile>>,
  mode: Parameters<typeof childWriteRecoveryPlanningFixture>[1] = "single",
  dryRun = false,
) {
  const fixture = await childWriteRecoveryPlanningFixture(world, mode, dryRun);
  const run = fixture.execution.start(fixture.descriptor, fixture.input, { dryRun });
  return { ...fixture, run };
}

function standaloneDescriptor(workflow: string, receipt: boolean) {
  if (receipt) {
    if (workflow === receiptRoot.descriptor.id) return receiptRoot.descriptor;
    if (workflow === receiptWriteDescriptor.id) return receiptWriteDescriptor;
    return undefined;
  }
  if (workflow === root.descriptor.id) return root.descriptor;
  if (workflow === writeFixtureDescriptor.id) return writeFixtureDescriptor;
  return undefined;
}

function startInput(mode: keyof typeof fixtureRoots, withReads: boolean) {
  if (withReads) return { emplId: WRITE_FIXTURE_EID, text: "same", mode: "ok" };
  if (mode === "receipt") return { name: WRITE_FIXTURE_EID };
  return { eid: WRITE_FIXTURE_EID };
}
