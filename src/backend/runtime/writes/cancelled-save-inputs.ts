import { auditCheckpointFreshness } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { readContinuationGate, readRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import { saveDigest } from "../../storage/sqlite/cancelled-save.js";
import { authenticatePriorWrite, authenticateRecheckGate } from "../execution/recheck-evidence.js";
import type { GateSourceRuntime } from "../gates/gate-source-runtime.js";
import { refreshPrerequisite, type ProbeReadDeps, type RecoveryReadInput } from "./recovery-activity.js";
import { rebuildScope } from "./write-resolution-binding.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

type Inputs = Pick<RecoveryReadInput, "descriptor" | "run" | "node" | "signal"> & {
  database: AuthorityDatabase;
  gateSources?: GateSourceRuntime;
  intent: Extract<RecoveryReadInput["intent"], { status: "parked" }>;
};
type Task = Extract<RuntimeFlowNode, { kind: "task" }>;

function omitted(input: Inputs, id: string) {
  const steps = new Set((input.run.envelope.stepOmissions ?? []).flatMap(entry => entry.workflow === undefined ? [entry.step] : []));
  return input.descriptor.stepOmissions.some(spec => steps.has(spec.step)
    && (spec.skips?.includes(id) === true || spec.alsoSkips?.includes(id) === true));
}

function original(input: Inputs, node: RuntimeFlowNode) {
  const { database, descriptor, run, intent } = input;
  return rebuildScope(database.authority, descriptor, { ...input.node, dependsOn: node.dependsOn },
    { run, intent, attempt: intent, arm: "operator-confirmed-absent" });
}

function authenticateSettled(input: Inputs, node: RuntimeFlowNode, scope: RuntimeScope) {
  const { database, run, intent, gateSources } = input;
  const { envelope } = run;
  const deps = { authority: database, ...(gateSources === undefined ? {} : { gateSources }) };
  if (node.kind === "gate") {
    const gate = envelope.continuation === undefined ? database.authority.gateResults.get(`${envelope.runId}:${node.id}`)
      : readContinuationGate(database.authority, envelope, node.id);
    if (gate === undefined) throw new Error("cancelled-save-gate-missing");
    authenticateRecheckGate({ deps, initial: run }, node, gate, { scope, fencedAt: Date.parse(intent.fencedAt) });
  }
  if (node.kind === "transaction") {
    const record = readRunCheckpoint(database.authority, envelope, node.id, true);
    if (record === undefined) throw new Error("cancelled-save-checkpoint-missing");
    authenticatePriorWrite({ deps, envelope, runId: envelope.runId }, node, record, { scope });
  }
}

function needsRead(input: Inputs, task: Task, refreshed: Set<string>, now: Date) {
  const { envelope } = input.run;
  const record = readRunCheckpoint(input.database.authority, envelope, task.id, true);
  if (record === undefined) throw new Error("cancelled-save-read-missing");
  if (record.assertion !== undefined) return false;
  if (task.replay === "always-rerun" || task.dependsOn.some(id => refreshed.has(id))) return true;
  return auditCheckpointFreshness({
    workflowId: envelope.workflow, runId: envelope.runId, startAt: input.node.id, nodes: descriptorRuntimeNodes(input.descriptor),
    replayed: [{ nodeId: task.id, taskId: task.uses.id, freshness: task.uses.freshness, provenance: record.provenance }],
    scheduled: [input.node.id], now, attempt: envelope.attempt,
    ...(envelope.freshnessOverride === undefined ? {} : { overrides: envelope.freshnessOverride }),
  }).length > 0;
}

function requiredInputs(input: Inputs) {
  const nodes = descriptorRuntimeNodes(input.descriptor);
  const needed = new Set<string>(input.node.dependsOn);
  const prior = nodes.slice(0, nodes.findIndex(node => node.id === input.node.id));
  for (const node of prior.toReversed()) {
    if (!needed.has(node.id) || node.kind === "transaction" || node.kind === "child-run" || omitted(input, String(node.id))) continue;
    if (node.kind === "task" && readRunCheckpoint(input.database.authority, input.run.envelope, node.id, true)?.assertion !== undefined) continue;
    node.dependsOn.forEach(id => needed.add(id));
  }
  return prior.filter(node => needed.has(node.id) && !omitted(input, String(node.id)));
}

export async function verifyCancelledInputs(input: Inputs, deps: ProbeReadDeps) {
  const refreshed = new Set<string>();
  for (const node of requiredInputs(input)) {
    if (omitted(input, String(node.id))) continue;
    const retained = original(input, { ...input.node, dependsOn: [node.id] }).outputs[node.id];
    if (retained === undefined) continue;
    if (node.kind === "task" && !needsRead(input, node, refreshed, deps.clock.now())) continue;
    const scope = original(input, node);
    authenticateSettled(input, node, scope);
    if (node.kind !== "task") continue;
    const fresh = await refreshPrerequisite(input, node, scope, deps);
    if (saveDigest(fresh) !== saveDigest(retained)) throw new Error("cancelled-save-prerequisite-changed");
    refreshed.add(node.id);
  }
}
