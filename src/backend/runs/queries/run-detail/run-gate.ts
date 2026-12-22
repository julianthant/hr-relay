import { readStoredGateRecords, readStoredRunWorkflow } from "../stored-run-read.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { referenceComparisonForGate } from "../../../../models/processing/workbooks/reference-fields.js";
import type { GateResultRecord } from "../../../../models/workflow/gates.js";
import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { findGateDecision } from "../../../../models/trust/gate-decisions.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunFoldRecord } from "../../projections/run-queue-projection.js";
import { deterministicUuid } from "../../lifecycle/support.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { requireTrustRun } from "../../trust/run-reader.js";
import { descriptorRuntimeNodes, runtimeNodeLabel } from "../../../../workflow-kit/workflow.js";
import { decisionAnswerer, type DecisionAnswerer } from "../../decisions/decision-answer.js";

import { reviewBeforeWriteDecision } from "./reference-review.js";

const absentGate = (reason: string) => ({ state: "absent", reason });

function settledGateWire(
  { runId, workflow: workflowId }: RunRecord["envelope"],
  stored: GateResultRecord | undefined,
  folded: RunFoldRecord["resolvedGates"][number] | undefined,
  answer: DecisionAnswerer | undefined,
): unknown {
  if (stored === undefined) {
    return absentGate(folded === undefined ? "this run declares no operator gate"
      : `this run's span stream recorded gate ${folded.gate} resolved at ${folded.resolvedAt}, `
        + "and authority holds no gate result row for it — the decision cannot be attributed to anyone");
  }
  if ("source" in stored) {
    return absentGate(`gate ${stored.gateId} was settled by ${stored.source.kind} source `
      + `${stored.source.sourceId} event ${stored.source.eventId} at ${stored.resolvedAt}; `
      + "this is a source result, not a human decision, so the operator verdict is absent");
  }
  const gateId = String(stored.gateId);
  const declaration = findGateDecision(workflowId, gateId);
  if (declaration === undefined) {
    return absentGate(`gate ${gateId} of ${workflowId} has no declared decision in `
      + "src/domain/trust/gate-decisions.ts, so this build cannot say what its stored answer means");
  }
  const leaves = evidenceLeaves(stored.result.value);
  const decided = leaves.find((leaf) => leaf.path === declaration.decisionPath);
  if (decided === undefined) {
    return absentGate(`gate ${gateId} stored no leaf at its declared decision path "${declaration.decisionPath}" `
      + `(it stored: ${leaves.map((leaf) => leaf.path).join(", ")})`);
  }
  const arm = declaration.arms.find((candidate) => candidate.value === decided.value);
  if (arm === undefined) {
    return absentGate(`gate ${gateId} stored ${JSON.stringify(decided.value)} at "${declaration.decisionPath}" and no `
      + `declared arm matches it (declared: ${declaration.arms.map((candidate) => candidate.value).join(", ")})`);
  }
  if (arm.outcome !== "approved" && arm.outcome !== "rejected") {
    return absentGate(`gate ${gateId} resolved as ${arm.outcome}, which is not an approve/reject verdict`);
  }
  return {
    state: "resolved",
    gateId: deterministicUuid(`gate:${runId}:${gateId}`),
    nodeId: stored.nodeId,
    label: gateId,
    resolution: arm.outcome,
    resolvedBy: stored.resolvedBy,
    resolvedAt: stored.resolvedAt,
    revision: 2,
    ...(answer === undefined || (gateId !== "review-work-study-date" && gateId !== ONBOARDING_WRITE_REVIEW_GATE && referenceComparisonForGate(gateId) === undefined)
      ? {} : { answer: answer(stored.commandId, { id: arm.value, label: arm.label }, stored.resolvedAt) }),
  };
}

function openGate(deps: RunDetailQueryDeps, run: RunRecord, authority: RunRecord, lifecycle: Extract<RunRecord["lifecycle"], { state: "parked-gate" }>) {
  const runId = run.envelope.runId;
  const descriptor = deps.canonical?.descriptors.resolve(run.envelope.workflow);
  const gateId = String(lifecycle.gateId);
  const gate = descriptor !== undefined && descriptor.version === run.envelope.descriptorVersion && descriptor.contractFingerprint === run.envelope.contractFingerprint
    ? descriptorRuntimeNodes(descriptor).find((node) => node.kind === "gate" && String(node.id) === gateId)
    : undefined;
  const decision = gate === undefined ? undefined : reviewBeforeWriteDecision(deps, authority, gateId);
  return {
    state: "open",
    gateId: deterministicUuid(`gate:${runId}:${lifecycle.gateId}`),
    nodeId: lifecycle.gateId,
    label: gate === undefined ? lifecycle.gateId : runtimeNodeLabel(gate),
    openedAt: lifecycle.parkedAt,
    revision: 1,
    ...(decision === undefined ? {} : { decision }),
  };
}

export function buildRunGate(
  deps: RunDetailQueryDeps,
  runId: string,
  row: RunFoldRecord | undefined,
  authority: RunRecord,
): unknown {
  const run = requireTrustRun(deps.runReader, runId);
  if (run.version !== authority.version) throw new Error(`TRUST_RUN_CHANGED: ${runId}`);
  const workflow = readStoredRunWorkflow(deps, run);
  if (workflow.state === "unavailable") {
    return run.lifecycle.state === "parked-gate" ? {
      state: "open", gateId: deterministicUuid(`gate:${runId}:${run.lifecycle.gateId}`),
      label: workflow.label, openedAt: run.lifecycle.parkedAt, revision: 1,
    } : { state: "absent", reason: workflow.label };
  }
  const stored = readStoredGateRecords(deps, run, workflow);
  for (const result of stored) {
    if (result.runId !== runId) throw new Error(`TRUST_EVIDENCE_IDENTITY_MISMATCH: gate for ${runId}`);
  }
  if (run.lifecycle.state === "parked-gate") return openGate(deps, run, authority, run.lifecycle);
  const answer = deps.operatorName === undefined || deps.canonical === undefined ? undefined
    : decisionAnswerer(deps.canonical.database.authority.commands, deps.operatorName);
  return settledGateWire(run.envelope, stored.at(-1), row?.resolvedGates.at(-1), answer);
}
