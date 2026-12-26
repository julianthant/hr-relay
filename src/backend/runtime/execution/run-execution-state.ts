import { parseCanonicalInputSnapshot } from "../../../models/workflow/canonical-input.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { AnyTask } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Fingerprint, IsoInstant, NodeId } from "../../../rules/identity/ids.js";
import type { TerminalDependencyEvidence, TerminalNotRunReason } from "../../../models/run/result.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeScope } from "../../../models/workflow/graph.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import type { RunPreviewStep } from "../../../models/run/result.js";
import type { RunExecutionContext, RunExecutionState } from "./run-execution-contract.js";

function taskIndexOf(stores: TaskStoreRegistry): ReadonlyMap<string, AnyTask> {
  const index = new Map<string, AnyTask>();
  for (const store of stores.stores) {
    for (const task of Object.values(store.tasks)) index.set(task.contract.id, task);
  }
  return index;
}

export function executionState(context: RunExecutionContext, accounting: RunExecutionState["accounting"], problems: string[]): RunExecutionState {
  const { deps, initial, descriptor, envelope, runId, omissionPlan, getRun, pauseAtBoundary } = context;
  const assertAccounting = (): void => { pauseAtBoundary(); accounting?.assertCurrent(); };
  let canonicalInput: JsonValue | undefined;
  try {
    canonicalInput = JsonValueSchema.parse(parseCanonicalInputSnapshot(descriptor.canonicalInput, initial.input.parsed,
      { owner: { kind: "run-input", id: runId }, source: initial.input, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash }));
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "canonical input snapshot failed to parse");
  }

  const taskIndex = taskIndexOf(deps.stores);
  const outputs: Record<string, JsonValue> = {};
  const checkpointRecords = new Map<string, RunCheckpointRecord>();
  context.bindQueueRecords(checkpointRecords);
  const childResultEvidence = new Map<string, Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>>();
  const gateResultEvidence = new Map<string, Extract<TerminalDependencyEvidence, { state: "gate-resolved" }>>();
  const skippedReasons = new Map<string, Exclude<TerminalNotRunReason, "operator-asserted">>();

  const assertedRecords = new Map<string, Readonly<{ step: string; assertedAt: IsoInstant; output: Readonly<{ schemaHash: Fingerprint; value: JsonValue }> }>>();

  const dryRunSteps = new Map<string, RunPreviewStep>();
  const previewOnly = new Set<string>();

  const scopeFor = (dependsOn: readonly NodeId[]): RuntimeScope => {
    if (canonicalInput === undefined) {
      throw new Error(`run ${runId} has no validated canonical input; entry validation must have refused`);
    }
    const picked: Record<string, JsonValue> = {};
    const asserted: string[] = [];
    for (const dependency of dependsOn) {
      const value = outputs[String(dependency)];
      if (value !== undefined) picked[String(dependency)] = value;
      if (value !== undefined && omissionPlan.asserted.has(String(dependency))) asserted.push(String(dependency));
    }
    return { input: canonicalInput, outputs: Object.freeze(picked), references: runWorkbookReferenceTypeIds(getRun().input.workbookReferences),
      ...(asserted.length === 0 ? {} : { asserted }),
      ...(envelope.dryRun ? { dryRun: { transactions: [...dryRunSteps.values()].filter(step => step.state === "transaction-preview") } } : {}),
      protectedInputBindings: retainedRunProtectedBindings(getRun()) };
  };
  return {
    accounting, assertAccounting, canonicalInput, taskIndex, outputs, checkpointRecords, childResultEvidence,
    gateResultEvidence, skippedReasons, assertedRecords, dryRunSteps, previewOnly, scopeFor,
  };
}
