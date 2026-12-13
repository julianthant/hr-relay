import { bindWorkflowDelegationTargets, descriptorRuntimeNodes, workflowProjections } from "../../../../src/workflow-kit/workflow.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH, type SettingsPatch } from "../../../../src/models/config/settings.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { childContinuationModules, childContinuationRoot, childExecutionModules, childExecutionRoot, childPolicyModules, childUnawaitedModules } from "../../fixtures/child-execution-workflows.js";
import { plan1Stores, plan1Contract } from "../../fixtures/plan1-operation-workflows.js";
import { UUID_4 } from "../../fixtures/phase1c-contract-fixtures.js";
import { canonicalChildExecution } from "./canonical-child-execution.js";
import type { createRunExecutorTestWorld } from "./run-executor-world.js";
import { createCredentialStore } from "../synthetic-storage-admission.js";

export function terminal(run: RunRecord, outcome: "cancelled" | "done" | "failed"): void {
  assert.ok(run.lifecycle.state === "terminal");
  assert.equal(run.lifecycle.outcome, outcome);
}

interface DelegationFixtureOptions {
  readonly policy: "cascade" | "independent";
  readonly unawaited?: boolean;
  readonly continuation?: boolean;
  readonly stores?: typeof plan1Stores;
  readonly observeExecution?: (run: RunRecord) => void;
  readonly nested?: boolean;
  readonly protectedChild?: ReturnType<typeof childPolicyModules>;
}

function delegationModules({ policy, unawaited = false, continuation = false, nested = false, protectedChild }: DelegationFixtureOptions) {
  const { root: compiled, modules } = protectedChild ?? (nested ? { root: childExecutionRoot, modules: childExecutionModules } : continuation ? { root: childContinuationRoot, modules: childContinuationModules }
    : unawaited ? childUnawaitedModules(policy) : childPolicyModules(policy));
  bindWorkflowDelegationTargets(modules.map(module => module.descriptor));
  assert.equal(plan1Contract.effect, "read");
  for (const module of modules) {
    assert.ok(descriptorRuntimeNodes(module.descriptor).every(node => node.kind !== "transaction"));
    assert.deepEqual(workflowProjections(module.descriptor).systems, []);
  }
  return { compiled, modules };
}

export async function createDelegationFixture(world: ReturnType<typeof createRunExecutorTestWorld>, options: DelegationFixtureOptions) {
  const { stores = plan1Stores, observeExecution, protectedChild } = options;
  const { compiled, modules } = delegationModules(options);
  const h = await world.executorHarness({ descriptor: compiled.descriptor, stores });
  const { database, clock, path, stateRoot } = h.authority;
  const patch = { "actor.label": { set: "Synthetic operator" } } as const;
  assert.equal(executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID },
    settings: createSettingsApplicationExecutor(settings => resolveConfigWithProvenance(settings, hostConfigFacts({}), clock,
      { stateRoot, artifactRoot: h.authority.profile.admission.artifactRoot }),
      createCredentialStore({ stateRoot })) }, {
    commandId: randomUUID(), family: "settings", type: "apply-settings", source: "settings-surface",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { expectedRevision: 1 },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  }).state, "applied");
  const applySettings = (patch: SettingsPatch) => {
    const active = database.authority.runtimeConfig.get(); assert.ok(active);
    const result = executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID },
      settings: createSettingsApplicationExecutor(settings => resolveConfigWithProvenance(settings, hostConfigFacts({}), clock,
      { stateRoot, artifactRoot: h.authority.profile.admission.artifactRoot }),
        createCredentialStore({ stateRoot })) }, {
      commandId: randomUUID(), family: "settings", type: "apply-settings", source: "person-preferences",
      requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { expectedRevision: active.settingsRevision },
      payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
    });
    assert.equal(result.state, "applied", JSON.stringify(result));
    const changed = database.authority.runtimeConfig.get(); assert.ok(changed);
    assert.equal(changed.settingsRevision, active.settingsRevision + 1);
    assert.notEqual(changed.configSnapshotId, active.configSnapshotId);
    return changed;
  };
  const execution = canonicalChildExecution(h.deps, database, path, {
    resolve: id => modules.find(module => module.descriptor.id === id)?.descriptor,
    options: { resources: (_reader, run) => {
      observeExecution?.(run);
      return {};
    } }
  });
  const root = execution.start(compiled.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false,
    ...(protectedChild === undefined ? {} : { protectedSubmissionBindings: [{ kind: "test-data-local", sourceId: UUID_4,
      inputPath: "emplId", name: "personLookupCanaryEid" }] }) });
  const currentRoot = () => { const run = database.authority.runs.get(root.envelope.runId); assert.ok(run); return run; };
  const child = () => { const children = database.authority.runs.listChildren(root.envelope.runId); assert.equal(children.length, 1); assert.ok(children[0]); return children[0]; };
  const cancel = () => CommandRequestSchema.parse({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { runId: root.envelope.runId, expectedVersion: currentRoot().version } });
  return { ...h.authority, deps: h.deps, execution, root, currentRoot, child, cancel, modules, applySettings };
}
