import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../../workflow-kit/workflow.js";
import { signatureSavePreviewed } from "../../../models/run/result-delegation.js";
import { ReadOathSignaturePlan } from "../../../models/workflows/oath-signature/read-signature-plan.js";
import { readRunPreviewResult } from "../../../models/run/result.js";
import { DryRunPreviewWireSchema } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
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

export function signerSkipReason(repositories: CanonicalDeps["database"]["authority"], run: RunRecord, preview: RunPreview | undefined) {
  const { workflow, runId, itemId, attempt } = run.envelope;
  if (workflow !== "oath-signature" || signatureSavePreviewed(preview)) return undefined;
  const checkpoint = repositories.runCheckpoints.latest(workflow, itemId, "signature-plan", runId);
  if (checkpoint?.attempt !== attempt) return "Save preview unavailable";
  const plan = ReadOathSignaturePlan.output.parse(checkpoint.output.value);
  if (plan.state !== "skipped") return "Save preview unavailable";
  return plan.reason === "no-crm-record" ? "No CRM record" : "Oath not signed in CRM";
}

const SKIP_DETAILS = {
  "condition-false": "Not needed for this run",
  "branch-not-selected": "Another path was selected",
  "operator-asserted": "Manual values",
  "step-omitted": "Done outside Relay",
};

const ALREADY_PRESENT_DETAIL: Readonly<Record<string, string>> = Object.freeze({
  ucpath: "Already in UCPath; the form was not staged.",
  onbase: "Already filed in OnBase; the import was not staged.",
});

function stageLabel(node: RuntimeNode | undefined, nodeId: string): string {
  if (node?.kind === "task") return node.label ?? node.uses.title;
  if (node?.kind === "transaction") return node.label ?? node.prepare.uses.title;
  return nodeId;
}

function alreadyPresentDetail(node: RuntimeNode | undefined): string {
  const system = node?.kind === "transaction" ? String(node.commit.uses.id).split("/")[0] : undefined;
  return (system === undefined ? undefined : ALREADY_PRESENT_DETAIL[system]) ?? "Existing completion observed; the form was not staged.";
}

function stageState(step: PreviewStep): "exercised" | "unavailable" | "skipped" {
  if (step.state === "not-run") return "skipped";
  return step.state === "unavailable" ? "unavailable" : "exercised";
}

function stageDetail(step: PreviewStep, node: RuntimeNode | undefined, stopped: ReadonlySet<string | undefined>): string {
  switch (step.state) {
    case "delegation-preview": return "Previewed child changes without saving.";
    case "publication-preview": return "Prepared and checked without saving.";
    case "not-run": return stopped.has(step.nodeId) ? "Required evidence unavailable" : SKIP_DETAILS[step.reason];
    case "unavailable": return "Needs a result from a live run";
    case "transaction-preview": return step.preview.outcome.state === "would-prepare"
      ? "Filled, verified and captured without submitting." : alreadyPresentDetail(node);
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

export function dryRunPreviewForLogs(deps: DryRunLogDeps, authority: RunRecord, row: RunFoldRecord | undefined) {
  if (!authority.envelope.dryRun) return undefined;
  const descriptor = deps.canonical?.descriptors.resolve(authority.envelope.workflow);
  if (deps.canonical === undefined || descriptor === undefined) return DryRunPreviewWireSchema.parse({ state: "unavailable", reason: "preview-authority-unavailable" });
  const result = runResultCurrent(authority) ? deps.canonical.database.authority.runResults.get(authority.envelope.runId) : undefined;
  const preview = result === undefined ? undefined : readRunPreviewResult(result);
  if (result === undefined || preview === undefined) return pendingOrUnavailable(deps, authority);
  const skip = signerSkipReason(deps.canonical.database.authority, authority, preview);
  const privateValue = runCanaryValueTest(authority, id => deps.authority.getRun(id));
  const stopped = new Set(row?.taskSpans.filter(span => span.attempt === result.attempt && span.notRunReason === "required-evidence-unavailable")
    .map(span => nodeIdOfTaskSpanPath(span.spanPath)));
  const nodes = descriptor.contractFingerprint === result.contractFingerprint ? descriptorRuntimeNodes(descriptor) : [];
  return DryRunPreviewWireSchema.parse({ state: "available", coverage: preview.coverage.state, stages: preview.steps.map((step, index) => {
    const node = nodes.find(candidate => candidate.id === step.nodeId);
    const samples = step.state === "transaction-preview" ? step.samples : [];
    const detail = step.nodeId === "signature-save" && step.state === "not-run" && skip ? skip : stageDetail(step, node, stopped);
    return { id: step.nodeId, label: stageLabel(node, String(step.nodeId)), state: stageState(step),
      ...(step.state === "transaction-preview" && step.preview.outcome.state === "would-prepare" ? { submitNotClicked: true } : {}),
      detail: detail + (index === preview.steps.length - 1 ? coverageSuffix(preview.coverage) : ""),
      ...(samples.length === 0 ? {} : { sample: { label: "dry-run sample", value: samples.map(sample =>
        `${sample.field}: ${privateValue(sample.value) ? "Redacted" : canonicalJsonStringify(sample.value)}`).join("; ") } }),
    };
  }) });
}
