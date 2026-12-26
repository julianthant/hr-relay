import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../../workflow-kit/workflow.js";
import { isStoredRecordIntegrityFailure } from "../../storage/sqlite/authority-errors.js";
import { deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest, readRunPreviewResult, type RunResultRecord } from "../../../models/run/result.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { SKIP_DETAILS } from "../../../models/dashboard/status-vocabulary.js";
import { DryRunPreviewWireSchema } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
import { displayPreview, displayResult, readDisplayEvidence } from "../../storage/sqlite/preview-result.js";
import { runResultCurrent } from "../../storage/sqlite/delegation-refresh.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { runCanaryValueTest } from "../projections/served-run-projection.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";

type RuntimeNode = ReturnType<typeof descriptorRuntimeNodes>[number];
type RunPreview = NonNullable<ReturnType<typeof readRunPreviewResult>>;
type PreviewStep = RunPreview["steps"][number];
type CanonicalDeps = NonNullable<RunDetailQueryDeps["canonical"]>;
type DryRunLogDeps = Readonly<{
  canonical?: Pick<CanonicalDeps, "descriptors" | "database">;
  authority: Pick<RunDetailQueryDeps["authority"], "getRun">;
}>;

type Repositories = CanonicalDeps["database"]["authority"];
type Evidence = { run: RunRecord; result: RunResultRecord; preview?: RunPreview | undefined };

type Resolved = Extract<RunResultRecord["dependencies"][number], { state: "resolved" }>;

function checkpointValue(repositories: Repositories, dependency: Resolved) {
  const { checkpoint: key, nodeId } = dependency;
  const { value: row } = readDisplayEvidence(() => repositories.runCheckpoints.get({ ...key, nodeId }), isStoredRecordIntegrityFailure);
  if (!row || row.runId !== key.runId || row.nodeId !== nodeId || row.attempt !== key.attempt || row.claimGeneration !== key.claimGeneration
    || row.workflowId !== key.workflowId || row.itemId !== key.itemId) return undefined;
  if (row.implFingerprint !== dependency.implFingerprint || row.contractFingerprint !== dependency.contractFingerprint
    || row.descriptorVersion !== dependency.descriptorVersion || row.output.schemaHash !== dependency.outputSchemaHash
    || deriveCheckpointOutputDigest(row.output) !== dependency.outputDigest
    || deriveCheckpointProvenanceDigest(row.provenance) !== dependency.provenanceDigest) return undefined;
  return row.output.value;
}

function previewOutput(repositories: Repositories, { run, result }: Evidence, nodeId: string) {
  const dependency = result.dependencies.find(entry => entry.nodeId === nodeId);
  if (dependency?.state !== "resolved") return undefined;
  const key = dependency.checkpoint;
  const { workflow, runId, itemId, attempt, contractFingerprint, descriptorVersion } = run.envelope;
  if (key.runId !== runId || key.workflowId !== workflow || key.itemId !== itemId || key.attempt !== attempt
    || key.claimGeneration !== Number(run.claimGeneration) || dependency.contractFingerprint !== contractFingerprint
    || dependency.descriptorVersion !== descriptorVersion) return undefined;
  return checkpointValue(repositories, dependency);
}

function exactPreview(descriptor: AnyWorkflowDescriptor, { run, result }: Evidence) {
  const { runId, attempt, contractFingerprint } = run.envelope;
  return descriptor.version === run.envelope.descriptorVersion && descriptor.contractFingerprint === contractFingerprint
    && result.contractFingerprint === contractFingerprint && result.descriptorVersion === descriptor.version && result.workflowId === descriptor.id
    && result.runId === runId && result.attempt === attempt && run.completion?.kind === "done" && run.completion.resultDigest === result.resultDigest;
}

export function savePreviewOf(repositories: Repositories, descriptor: AnyWorkflowDescriptor | undefined, evidence: Evidence) {
  const { preview, result } = evidence;
  const classify = descriptor?.presentation?.savePreview;
  if (!descriptor || !classify || !preview) return undefined;
  const exact = exactPreview(descriptor, evidence);
  const fact = classify(preview, result, nodeId => exact ? previewOutput(repositories, evidence, nodeId) : undefined);
  return fact && !exact ? { nodeId: fact.nodeId, state: "unavailable" as const } : fact;
}

const ALREADY_PRESENT_DETAIL: Readonly<Record<string, string>> = Object.freeze({
  ucpath: "Already in UCPath; the form was not staged.",
  onbase: "Already filed in OnBase; the import was not staged.",
});

function stageLabel(node: RuntimeNode | undefined, nodeId: string): string {
  if (node?.kind === "task") return node.label ?? node.uses.title;
  if (node?.kind === "transaction") return node.label ?? node.prepare.uses.title;
  return node?.kind === "gate" ? node.label : nodeId;
}

function alreadyPresentDetail(node: RuntimeNode | undefined): string {
  const system = node?.kind === "transaction" ? String(node.commit.uses.id).split("/")[0] : undefined;
  return (system === undefined ? undefined : ALREADY_PRESENT_DETAIL[system]) ?? "Existing completion observed; the form was not staged.";
}

function stageState(step: PreviewStep): "exercised" | "unavailable" | "skipped" {
  if (step.state === "not-run") return "skipped";
  return step.state === "unavailable" ? "unavailable" : "exercised";
}

function stageDetail(step: PreviewStep, node: RuntimeNode | undefined, stopped: ReadonlySet<string | undefined>, typed: ReadonlySet<string>): string {
  switch (step.state) {
    case "delegation-preview": return "Previewed child changes without saving.";
    case "publication-preview": return "Prepared and checked without saving.";
    case "not-run":
      if (stopped.has(step.nodeId)) return "Required evidence unavailable";
      if (step.reason === "step-omitted" && node && node.kind !== "transaction" && typed.has(step.nodeId)) return SKIP_DETAILS["operator-asserted"];
      return SKIP_DETAILS[step.reason];
    case "unavailable": return "Needs a result from a live run";
    case "transaction-preview": return step.preview.outcome.state === "would-prepare"
      ? "Filled, verified and captured without submitting" : alreadyPresentDetail(node);
    default: return "Completed from recorded workflow evidence.";
  }
}

function coverageSuffix(coverage: RunPreview["coverage"]): string {
  if (coverage.state !== "partial") return "";
  return coverage.reason === "historical-first-transaction-only" ? " Historical partial preview; later stages were not recorded."
    : " Delegated work was dispatched without waiting for its preview.";
}

function pendingOrUnavailable(deps: DryRunLogDeps, authority: RunRecord) {
  const descriptor = deps.canonical?.descriptors.resolve(authority.envelope.workflow);
  const support = descriptor?.contractFingerprint === authority.envelope.contractFingerprint ? workflowDryRunSupport(descriptor) : undefined;
  if (authority.envelope.parent !== undefined && support?.state === "unsupported" && support.reason === "no-transaction-node") return undefined;
  return DryRunPreviewWireSchema.parse(authority.lifecycle.state !== "terminal" ? { state: "pending" }
    : { state: "unavailable", reason: authority.lifecycle.outcome === "done" ? "preview-result-unreadable" : "preview-not-completed" });
}

function stageSave(step: PreviewStep, save: ReturnType<typeof savePreviewOf>, privateValue: (value: string) => boolean) {
  const fact = step.nodeId === save?.nodeId && !(step.state === "not-run" && step.reason === "step-omitted") ? save : undefined;
  if (fact?.state === "unavailable") return { state: "unavailable", detail: "Save preview unavailable" };
  if (fact?.state === "skipped") return { state: "skipped", detail: fact.reason };
  return { state: stageState(step),
    ...(fact?.date && !privateValue(fact.date.value) ? { proposedDate: fact.date } : {}),
    ...(step.state === "transaction-preview" && step.preview.outcome.state === "would-prepare" ? { submitNotClicked: true } : {}) };
}

function logResult(run: RunRecord, descriptor: AnyWorkflowDescriptor, repositories: Repositories) {
  if (!runResultCurrent(run)) return {};
  const read = () => repositories.runResults.get(run.envelope.runId);
  const saveOnly = run.envelope.parent?.edgeId === "approved-records" && descriptor.presentation?.savePreview !== undefined && run.lifecycle.outcome === "done";
  const result = saveOnly ? displayResult(read) : read();
  const preview = result === undefined ? undefined : saveOnly ? displayPreview(result) : readRunPreviewResult(result);
  return { result, preview, saveOnly };
}

export function dryRunPreviewForLogs(deps: DryRunLogDeps, authority: RunRecord, row: RunFoldRecord | undefined) {
  if (!authority.envelope.dryRun) return undefined;
  const descriptor = deps.canonical?.descriptors.resolve(authority.envelope.workflow);
  if (deps.canonical === undefined || descriptor === undefined) return DryRunPreviewWireSchema.parse({ state: "unavailable", reason: "preview-authority-unavailable" });
  const { result, preview, saveOnly } = logResult(authority, descriptor, deps.canonical.database.authority);
  if (saveOnly && !preview) return DryRunPreviewWireSchema.parse({ state: "unavailable", reason: "save-preview-unavailable" });
  if (result === undefined || preview === undefined) return pendingOrUnavailable(deps, authority);
  const save = savePreviewOf(deps.canonical.database.authority, descriptor, { run: authority, preview, result });
  const privateValue = runCanaryValueTest(authority, id => deps.authority.getRun(id));
  const stopped = new Set(row?.taskSpans.filter(span => span.attempt === result.attempt && span.notRunReason === "required-evidence-unavailable")
    .map(span => nodeIdOfTaskSpanPath(span.spanPath)));
  const nodes = descriptor.contractFingerprint === result.contractFingerprint ? descriptorRuntimeNodes(descriptor) : [];
  const typed = new Set(authority.envelope.stepOmissions?.flatMap(entry => {
    if (entry.workflow !== undefined || Object.keys(entry.facts).length === 0) return [];
    return descriptor.stepOmissions.find(spec => spec.step === entry.step)?.skips ?? [];
  }));
  return DryRunPreviewWireSchema.parse({ state: "available", coverage: preview.coverage.state, stages: preview.steps.map((step, index) => {
    const node = nodes.find(candidate => candidate.id === step.nodeId);
    const samples = step.state === "transaction-preview" ? step.samples : [];
    const status = stageSave(step, save, privateValue);
    const detail = status.detail ?? stageDetail(step, node, stopped, typed);
    return { id: step.nodeId, label: stageLabel(node, String(step.nodeId)), ...status,
      detail: detail + (index === preview.steps.length - 1 ? coverageSuffix(preview.coverage) : ""),
      ...(samples.length === 0 ? {} : { sample: { label: "dry-run sample", value: samples.map(sample =>
        `${sample.field}: ${privateValue(sample.value) ? "Redacted" : canonicalJsonStringify(sample.value)}`).join("; ") } }),
    };
  }) });
}
