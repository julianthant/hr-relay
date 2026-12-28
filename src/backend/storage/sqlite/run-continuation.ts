import type { GateResultRecord } from "../../../models/workflow/gates.js";
import { settledGateResume } from "../../../rules/runs/gate-settlement.js";
import { validateNativeLifecycleRequest } from "./native-lifecycle-request.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { RunContinuationSchema } from "../../../models/run/continuation.js";
import type { RunEnvelope } from "../../../models/run/envelope.js";
import type { RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

export class RunContinuationRefusedError extends Error {
  readonly code = "RUN_CONTINUATION_REFUSED";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RunContinuationRefusedError";
  }
}

type ContinuationRepositories = Pick<AuthorityRepositories, "runCheckpoints" | "gateResults">
  & { readonly runs: Pick<AuthorityRepositories["runs"], "get">;
    readonly dependencies?: Pick<AuthorityRepositories["dependencies"], "cancellationOutcome">;
    readonly lifecycleJournal?: Pick<AuthorityRepositories["lifecycleJournal"], "findContinuationIssue"> };

export function continuationEvidenceDigest(value: unknown) {
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(value)));
}

function sourceIdentityDigest(run: RunRecord) {
  const { continuation: _continuation, priority: _priority, startAt: _startAt, ...envelope } = run.envelope;
  return continuationEvidenceDigest({ envelope, input: run.input });
}

export function validateRunContinuation(repositories: ContinuationRepositories, envelope: RunEnvelope): readonly RunRecord[] {
  const continuation = envelope.continuation;
  if (continuation === undefined) return [];
  if (!RunContinuationSchema.safeParse(continuation).success) throw new RunContinuationRefusedError("run-continuation-schema-invalid");
  const owner = repositories.runs.get(envelope.runId);
  if (owner === undefined || canonicalJsonStringify(owner.envelope) !== canonicalJsonStringify(envelope)) throw new RunContinuationRefusedError("run-continuation-owner-mismatch");
  const issue = repositories.lifecycleJournal?.findContinuationIssue(envelope.runId);
  if (issue?.result.kind !== "run" || issue.result.runId !== envelope.runId || issue.result.appliedVersion > owner.version
    || canonicalJsonStringify(issue.result.continuation) !== canonicalJsonStringify(continuation)) throw new RunContinuationRefusedError("run-continuation-issuance-unavailable");
  return continuation.sources.map(source => {
    const run = repositories.runs.get(source.runId);
    const cancelledChild = run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled"
      && envelope.parent !== undefined && run.envelope.parent !== undefined
      && canonicalJsonStringify(run.envelope.parent) === canonicalJsonStringify(envelope.parent);
    if (run === undefined || source.runId !== envelope.runId && run.version !== source.version
      || sourceIdentityDigest(run) !== source.identityDigest
      || run.envelope.attempt !== source.attempt || run.envelope.workflow !== envelope.workflow
      || run.envelope.itemId !== envelope.itemId || run.envelope.descriptorVersion !== envelope.descriptorVersion
      || run.envelope.contractFingerprint !== envelope.contractFingerprint
      || run.envelope.configFingerprint !== envelope.configFingerprint
      || run.envelope.dryRun !== envelope.dryRun
      || source.runId !== envelope.runId && !cancelledChild && (run.lifecycle.state !== "terminal" || !["failed", "interrupted"].includes(run.lifecycle.outcome))) {
      throw new RunContinuationRefusedError("run-continuation-source-unavailable");
    }
    if (cancelledChild && source.runId !== envelope.runId) {
      if (repositories.dependencies === undefined) throw new RunContinuationRefusedError("run-continuation-cancellation-authority-unavailable");
      repositories.dependencies.cancellationOutcome(source.runId);
    }
    return run;
  });
}

export function captureRunContinuation(repositories: ContinuationRepositories, run: RunRecord) {
  validateRunContinuation(repositories, run.envelope);
  return continuationSnapshot(repositories, run);
}

export function continuationSnapshot(repositories: ContinuationRepositories, run: RunRecord, throughGeneration = Number.POSITIVE_INFINITY) {
  const sources = new Map(run.envelope.continuation?.sources.map(source => [source.runId, source]));
  sources.set(run.envelope.runId, { runId: run.envelope.runId, version: run.version, attempt: run.envelope.attempt,
    identityDigest: sourceIdentityDigest(run) });
  const checkpoints = new Map(run.envelope.continuation?.checkpoints.map(row => [row.nodeId, row]));
  for (const row of repositories.runCheckpoints.listByRunAttempt(run.envelope.workflow, run.envelope.itemId, run.envelope.runId, run.envelope.attempt)) {
    if (row.claimGeneration > throughGeneration) continue;
    checkpoints.set(row.nodeId, { nodeId: row.nodeId, runId: row.runId, attempt: row.attempt,
      claimGeneration: row.claimGeneration, digest: continuationEvidenceDigest(row) });
  }
  const gates = new Map(run.envelope.continuation?.gates.map(row => [row.nodeId, row]));
  for (const row of repositories.gateResults.listByRun(run.envelope.runId)) {
    gates.set(row.nodeId, { nodeId: row.nodeId, gateId: row.gateId, runId: row.runId, digest: continuationEvidenceDigest(row) });
  }
  return RunContinuationSchema.parse({ sources: [...sources.values()], checkpoints: [...checkpoints.values()], gates: [...gates.values()] });
}

export function matchesGateSettlement(repositories: AuthorityRepositories, run: RunRecord, gate: GateResultRecord) {
  const expected = settledGateResume(repositories.timelineEvents, run, gate);
  if (expected === undefined) return false;
  const { commandId } = expected;
  const command = repositories.lifecycleJournal.getCommand(commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "transition"
    || command.commandId !== commandId || command.recordedAt < gate.resolvedAt
    || canonicalJsonStringify(command.request) !== canonicalJsonStringify(expected)) return false;
  validateNativeLifecycleRequest(command);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  return matchesGateResumeAudit(audit, command, expected);
}

function matchesGateResumeAudit(
  audit: ReturnType<AuthorityRepositories["lifecycleJournal"]["findAuditByCommand"]>,
  command: Extract<ReturnType<AuthorityRepositories["lifecycleJournal"]["getCommand"]>, { kind: "run-lifecycle" }>,
  expected: NonNullable<ReturnType<typeof settledGateResume>>,
) {
  const { commandId, runId, expectedVersion } = expected;
  if (audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || String(audit.auditId) !== commandId
    || audit.completedAt < command.recordedAt || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return false;
  return audit.result.kind === "run" && audit.result.runId === runId
    && audit.result.appliedVersion === expectedVersion + 1 && audit.result.terminal === undefined;
}

export function readContinuationGate(repositories: ContinuationRepositories, envelope: RunEnvelope, nodeId: string) {
  const ownRows = repositories.gateResults.listByRun(envelope.runId).filter(row => row.nodeId === nodeId);
  if (ownRows.length > 1) throw new RunContinuationRefusedError("run-continuation-gate-ambiguous");
  const own = ownRows[0];
  if (own !== undefined) return own;
  validateRunContinuation(repositories, envelope);
  const reference = envelope.continuation?.gates.find(row => row.nodeId === nodeId);
  if (reference === undefined) return undefined;
  const retained = repositories.gateResults.get(`${reference.runId}:${reference.gateId}`);
  if (retained === undefined || continuationEvidenceDigest(retained) !== reference.digest) throw new RunContinuationRefusedError("run-continuation-gate-unavailable");
  return retained;
}

export function retainedCheckpoint(repositories: Pick<AuthorityRepositories, "runCheckpoints">, envelope: RunEnvelope,
  reference: NonNullable<RunEnvelope["continuation"]>["checkpoints"][number]) {
  const row = repositories.runCheckpoints.get({ workflowId: envelope.workflow, itemId: envelope.itemId,
    nodeId: reference.nodeId, attempt: reference.attempt, claimGeneration: reference.claimGeneration, runId: reference.runId });
  if (row === undefined || row.runId !== reference.runId || continuationEvidenceDigest(row) !== reference.digest) throw new RunContinuationRefusedError("run-continuation-checkpoint-unavailable");
  return row;
}

export function originalCheckpoint(repositories: Pick<AuthorityRepositories, "runCheckpoints"> & Pick<ContinuationRepositories, "lifecycleJournal">,
  source: RunRecord, nodeId: string, claimGeneration: number) {
  const own = repositories.runCheckpoints.listByAttempt(source.envelope.workflow, source.envelope.itemId, nodeId, source.envelope.attempt)
    .filter(row => row.runId === source.envelope.runId && row.claimGeneration <= claimGeneration).at(-1);
  if (own !== undefined) return own;
  if (source.envelope.continuation === undefined) return undefined;
  if (repositories.lifecycleJournal === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
  const created = repositories.lifecycleJournal.findContinuationIssue(source.envelope.runId, 1);
  const reference = created?.result.kind === "run" && ["create", "retry", "recover"].includes(created.request.operation)
    ? created.result.continuation?.checkpoints.find(row => row.nodeId === nodeId && row.runId !== source.envelope.runId) : undefined;
  return reference === undefined ? undefined : retainedCheckpoint(repositories, source.envelope, reference);
}

function ownRunCheckpoint(repositories: Pick<AuthorityRepositories, "runCheckpoints">, envelope: RunEnvelope, nodeId: string) {
  return repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, nodeId, envelope.attempt)
    .filter(row => row.runId === envelope.runId).at(-1);
}

export function readAttemptOrContinuationCheckpoint(repositories: Parameters<typeof readRunCheckpoint>[0], envelope: RunEnvelope, nodeId: string) {
  return envelope.continuation === undefined ? ownRunCheckpoint(repositories, envelope, nodeId)
    : readRunCheckpoint(repositories, envelope, nodeId, true);
}

export function readRunCheckpoint(repositories: Pick<AuthorityRepositories, "runCheckpoints"> & { readonly runs?: Pick<AuthorityRepositories["runs"], "get">; readonly lifecycleJournal?: Pick<AuthorityRepositories["lifecycleJournal"], "findContinuationIssue">; readonly gateResults?: AuthorityRepositories["gateResults"] }, envelope: RunEnvelope, nodeId: string, freshTasks = false, referenceTypeId?: string) {
  if (envelope.continuation !== undefined) {
    if (repositories.runs === undefined || repositories.gateResults === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
    validateRunContinuation({ ...repositories, runs: repositories.runs, gateResults: repositories.gateResults }, envelope);
    const own = ownRunCheckpoint(repositories, envelope, nodeId);
    if (own !== undefined) return own;
    const reference = envelope.continuation.checkpoints.find(row => row.nodeId === nodeId);
    return reference === undefined ? undefined : retainedCheckpoint(repositories, envelope, reference);
  }
  const own = () => ownRunCheckpoint(repositories, envelope, nodeId);
  if (envelope.sourceBound !== undefined || freshTasks && envelope.recovery === "restart-from-start") return own();
  const latest = repositories.runCheckpoints.latest(envelope.workflow, envelope.itemId, nodeId, envelope.runId);
  if (!freshTasks || latest === undefined || latest.runId === envelope.runId) return latest;
  if (envelope.retryOf === undefined && writtenUnderCancel(repositories.runs, latest.runId)) return own();
  if (referenceTypeId !== undefined) {
    const selection = (runId: string) => {
      const run = repositories.runs?.get(runId);
      if (run === undefined) throw new RunContinuationRefusedError("run-checkpoint-reference-owner-unavailable");
      return canonicalJsonStringify((run.input.workbookReferences ?? []).filter(bound => parseRunWorkbookReference(bound).request.typeId === referenceTypeId));
    };
    if (selection(latest.runId) !== selection(envelope.runId)) return own();
  }
  return latest;
}

function writtenUnderCancel(runs: Pick<AuthorityRepositories["runs"], "get"> | undefined, runId: string): boolean {
  for (let run = runs?.get(runId); run !== undefined; run = run.envelope.parent === undefined ? undefined : runs?.get(run.envelope.parent.runId)) {
    if (run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled") return true;
  }
  return false;
}
