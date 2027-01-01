import type { CheckClaim } from "./held-check-replays.js";
import type { RunRecord } from "../../../models/run/record.js";
import { findGateDecision } from "../../../models/trust/gate-decisions.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint, type GateResultRecord, type OperatorGateResultRecord, type SourceGateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { continuationEvidenceDigest, matchesGateSettlement, validateRunContinuation } from "../../storage/sqlite/run-continuation.js";
import { CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { authenticateWorkbookReferenceExecution } from "../workbooks.js";

type Gate = Extract<RuntimeFlowNode, { kind: "gate" }>;
type Binding = NonNullable<Extract<RunRecord["lifecycle"], { state: "parked-gate" }>["sourceBinding"]>;

export function matchesApproval(repositories: AuthorityRepositories, initial: RunRecord, gate: OperatorGateResultRecord) {
  if (findGateDecision(initial.envelope.workflow, gate.gateId)?.resolution.source !== "workbook-reference") {
    return repositories.commands.matchesGateApproval(gate);
  }
  const choice = authenticateWorkbookReferenceExecution(repositories, initial, "recheck");
  return choice !== undefined && canonicalJsonStringify(choice.gate) === canonicalJsonStringify(gate);
}

export function matchesGateBinding({ source }: SourceGateResultRecord, binding: Binding) {
  return source.attempt === binding.attempt && source.kind === binding.kind && source.sourceId === binding.sourceId
    && source.correlationKey === binding.correlationKey && source.correlationDigest === binding.correlationDigest;
}

function sourceOwner({ lifecycleJournal }: AuthorityRepositories, gate: SourceGateResultRecord) {
  const owner = lifecycleJournal.findGatePark(gate.runId, gate.gateId, gate.expectedVersion);
  if (owner?.operation !== "worker-transition") return undefined;
  const audit = lifecycleJournal.findAuditByCommand(owner.commandId);
  if (!audit || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run"
    || audit.result.runId !== gate.runId || audit.result.appliedVersion !== gate.expectedVersion
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(owner)) return undefined;
  return owner;
}

function storedBinding(repositories: AuthorityRepositories, gate: SourceGateResultRecord) {
  const owner = sourceOwner(repositories, gate);
  if (!owner) return undefined;
  const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(owner.request);
  if (!parsed.success || parsed.data.runId !== gate.runId || parsed.data.commandId !== owner.commandId) return undefined;
  const park = parsed.data.lifecycle;
  if (park.state !== "parked-gate" || park.gateId !== gate.gateId || !park.sourceBinding) return undefined;
  return park.sourceBinding;
}

function sourcePark(repositories: AuthorityRepositories, node: Gate, gate: SourceGateResultRecord) {
  const binding = storedBinding(repositories, gate);
  if (!binding || node.resolvedBy === "operator") return false;
  return binding.parkedVersion === gate.expectedVersion && binding.resultSchemaHash === gate.result.schemaHash
    && binding.eventSchemaHash === deriveSchemaHash(node.subscribes.event, "output") && binding.correlationKey === node.subscribes.correlationKey
    && (node.resolvedBy === "external" ? binding.kind === "external" && binding.sourceId === node.subscribes.sourceId
      : binding.kind === "workflow" && binding.sourceId === node.subscribes.workflow.id) && matchesGateBinding(gate, binding);
}

type GateContext = { repositories: AuthorityRepositories; run: RunRecord; answer: CheckClaim };

export function heldGateSettlement({ repositories, run, answer }: GateContext, node: Gate, gate: GateResultRecord) {
  if (Date.parse(gate.resolvedAt) > Date.parse(answer.fencedAt) || !settledGate(repositories, run, node, gate)
    || gate.result.schemaHash !== deriveSchemaHash(node.result, "output") || !node.result.safeParse(gate.result.value).success) return false;
  if (gate.runId !== run.envelope.runId) {
    const ref = answer.continuation?.gates.find(row => row.nodeId === node.id);
    if (!ref || ref.runId !== gate.runId || ref.gateId !== gate.gateId || ref.digest !== continuationEvidenceDigest(gate)) return false;
  }
  return true;
}

function settledGate(repositories: AuthorityRepositories, run: RunRecord, node: Gate, gate: GateResultRecord) {
  if (gate.nodeId !== node.id || String(gate.gateId) !== node.id || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) return false;
  const source = gate.runId === run.envelope.runId ? run : validateRunContinuation(repositories, run.envelope).find(row => row.envelope.runId === gate.runId);
  if (!source || canonicalJsonStringify(source.input.parsed) !== canonicalJsonStringify(run.input.parsed) || !matchesGateSettlement(repositories, source, gate)) return false;
  if (node.resolvedBy === "operator") return "commandId" in gate && matchesApproval(repositories, run, gate);
  return "source" in gate && gate.source.attempt === source.envelope.attempt && sourcePark(repositories, node, gate);
}
