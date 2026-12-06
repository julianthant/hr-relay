import type { DatabaseSync } from "node:sqlite";
import type { RunRecord } from "../../../../models/run/record.js";
import { readRunPreviewResult, deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest,
  terminalDelegationDependencyRecord, terminalGateDependencyRecord, terminalEvidenceResult, type RunResultRecord } from "../../../../models/run/result.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { delegationJoinDisposition, type DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { CountRowSchema } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { readDelegationInvocationEvidence } from "../delegation-authority.js";
import type { readContinuationGate } from "../run-continuation.js";
import type { AuthenticatedRunContinuation } from "../run-continuation-delegation.js";

type Dependency = RunResultRecord["dependencies"][number];
type ResolvedDelegation = Extract<Dependency, { state: "child-resolved" | "delegation-resolved" }>;

export type StoredTerminalDependencyConnection = Readonly<{
  prepare: DatabaseSync["prepare"];
  continuation(envelope: RunRecord["envelope"]): Pick<AuthenticatedRunContinuation, "delegation">;
  currentManifests(runId: string, version: number): readonly DelegationManifest[];
  findInvocation: AuthorityRepositories["lifecycleJournal"]["findDelegationInvocation"];
  readDelegationEvidence(commandId: string, scopePath: Set<string>, cited: ResolvedDelegation): ReturnType<typeof readDelegationInvocationEvidence>;
  assertResultMatchesRun(result: RunResultRecord, run: RunRecord): void;
  assertEvidenceOwner(result: RunResultRecord): void;
  parseCheckpoint(row: unknown): RunCheckpointRecord;
  readCheckpoint(key: string): RunCheckpointRecord | undefined;
  readGate(envelope: RunRecord["envelope"], nodeId: string): ReturnType<typeof readContinuationGate>;
}>;

type TerminalVisit = Readonly<{ depth: number; visited: Set<string> }>;
type TerminalScope = Readonly<{ result: RunResultRecord; current: RunRecord; preview: ReturnType<typeof readRunPreviewResult>;
  continuation: ReturnType<StoredTerminalDependencyConnection["continuation"]> | undefined }>;

function receiptId(current: RunRecord, dependency: ResolvedDelegation) {
  return dependency.state === "delegation-resolved" ? dependency.invocationCommandId
    : lifecycleCommandId("delegation-invocation", { runId: current.envelope.runId, attempt: current.envelope.attempt, nodeId: dependency.nodeId });
}

function assertReceiptSet(
  connection: Pick<StoredTerminalDependencyConnection, "currentManifests" | "findInvocation">, result: RunResultRecord, current: RunRecord,
): void {
  const invocations = connection.currentManifests(current.envelope.runId, current.version).map(manifest => {
    const invocation = connection.findInvocation(manifest.manifestId);
    if (invocation === undefined) throw new Error("delegation-invocation-authority-unavailable");
    return invocation;
  });
  const receipts = result.dependencies.filter(dependency => dependency.state === "child-resolved" || dependency.state === "delegation-resolved");
  const receiptIds = receipts.filter(dependency => dependency.parentRunId === current.envelope.runId).map(dependency => receiptId(current, dependency));
  if (canonicalJsonStringify(invocations.map(command => command.commandId).sort()) !== canonicalJsonStringify([...receiptIds].sort())) {
    throw new Error("terminal-delegation-receipt-set-mismatch");
  }
}

function assertResolvedDelegation(
  connection: StoredTerminalDependencyConnection, scope: TerminalScope, dependency: ResolvedDelegation, visit: TerminalVisit,
): void {
  const { current, continuation, preview } = scope;
  const evidence = dependency.parentRunId === current.envelope.runId
    ? connection.readDelegationEvidence(receiptId(current, dependency), new Set(), dependency)
    : continuation?.delegation(String(dependency.nodeId), String(dependency.edgeId));
  if (evidence === undefined || evidence.parentRunId !== dependency.parentRunId) throw new Error("terminal-continuation-delegation-unavailable");
  if (canonicalJsonStringify(terminalDelegationDependencyRecord(evidence)) !== canonicalJsonStringify(dependency)
    || delegationJoinDisposition(evidence.manifest, evidence.children.map(member => member.run.lifecycle.state === "terminal"
      ? member.run.lifecycle.outcome : "active")) !== "satisfied") throw new Error("terminal-delegation-dependency-canonical-mismatch");
  for (const member of evidence.children) {
    if (readRunPreviewResult(member.result) !== undefined && (!current.envelope.dryRun || !member.run.envelope.dryRun
      || preview?.kind !== "delegated-dry-run-preview"
      || !preview.steps.some(step => step.nodeId === dependency.nodeId && step.state === "delegation-preview"))) throw new Error("terminal-child-preview-accounting-mismatch");
    connection.assertResultMatchesRun(member.result, member.run);
    if (terminalEvidenceResult(member.result) === undefined) {
      assertStoredTerminalDependencies(connection, member.result, member.run, { depth: visit.depth + 1, visited: visit.visited });
    } else connection.assertEvidenceOwner(member.result);
  }
}

function assertMarkedCheckpoint(
  connection: Pick<StoredTerminalDependencyConnection, "prepare" | "parseCheckpoint">,
  { result, current }: TerminalScope, dependency: Extract<Dependency, { state: "asserted" }>,
): void {
  const rows = connection.prepare(`
          SELECT * FROM run_checkpoints
          WHERE workflow = ? AND item_id = ? AND node_id = ? AND attempt = ? AND run_id = ?
        `).all(result.workflowId, current.envelope.itemId, dependency.nodeId, result.attempt, result.runId);
  const matching = rows.map(row => connection.parseCheckpoint(row)).filter(row => row.assertion?.step === dependency.step
    && row.output.schemaHash === dependency.outputSchemaHash && deriveCheckpointOutputDigest(row.output) === dependency.outputDigest);
  if (matching.length !== 1) {
    throw new Error(
      `terminal dependency ${dependency.nodeId} is marked asserted for step ${dependency.step} `
      + `but ${String(matching.length)} marked checkpoint row(s) bind that assertion at the terminal attempt`,
    );
  }
}

function assertUnrunCheckpoint(
  connection: Pick<StoredTerminalDependencyConnection, "prepare">, { result, current }: TerminalScope,
  dependency: Extract<Dependency, { state: "not-run" }>,
): void {
  const executions = CountRowSchema.parse(connection.prepare(`
          SELECT count(*) AS count FROM run_checkpoints
          WHERE workflow = ? AND item_id = ? AND node_id = ? AND attempt = ?
        `).get(result.workflowId, current.envelope.itemId, dependency.nodeId, result.attempt));
  if (executions.count > 0) {
    throw new Error(
      `terminal dependency ${dependency.nodeId} is marked ${dependency.reason} `
      + "but has a stored checkpoint for the terminal attempt",
    );
  }
}

function assertExactCheckpoint(
  connection: Pick<StoredTerminalDependencyConnection, "readCheckpoint">,
  dependency: Exclude<Dependency, ResolvedDelegation | { state: "asserted" | "not-run" | "gate-resolved" }>,
): void {
  const stored = connection.readCheckpoint(checkpointLookupKey(dependency.checkpoint.workflowId, dependency.checkpoint.itemId,
    dependency.nodeId, dependency.checkpoint.attempt, dependency.checkpoint.claimGeneration));
  if (stored === undefined) throw new Error(`terminal dependency ${dependency.nodeId} has no exact stored checkpoint`);
  if (stored.runId !== dependency.checkpoint.runId
    || stored.output.schemaHash !== dependency.outputSchemaHash
    || stored.descriptorVersion !== dependency.descriptorVersion
    || stored.contractFingerprint !== dependency.contractFingerprint
    || stored.implFingerprint !== dependency.implFingerprint
    || deriveCheckpointOutputDigest(stored.output) !== dependency.outputDigest
    || deriveCheckpointProvenanceDigest(stored.provenance) !== dependency.provenanceDigest
    || canonicalJsonStringify(stored.operationSources ?? null) !== canonicalJsonStringify(dependency.operationSources ?? null)) {
    throw new Error(`terminal dependency ${dependency.nodeId} does not match its exact stored checkpoint`);
  }
}

function assertResolvedGate(
  connection: Pick<StoredTerminalDependencyConnection, "readGate">, current: RunRecord,
  dependency: Extract<Dependency, { state: "gate-resolved" }>,
): void {
  const gate = connection.readGate(current.envelope, String(dependency.nodeId));
  if (gate === undefined || canonicalJsonStringify(terminalGateDependencyRecord(dependency.nodeId, gate)) !== canonicalJsonStringify(dependency)) {
    throw new Error("terminal-gate-dependency-canonical-mismatch");
  }
}

export function assertStoredTerminalDependencies(
  connection: StoredTerminalDependencyConnection, result: RunResultRecord, current: RunRecord,
  visit: TerminalVisit = { depth: 0, visited: new Set() },
): void {
  if (visit.depth > 16 || visit.visited.has(result.runId)) throw new Error("terminal-child-dependency-cycle-or-depth");
  visit.visited.add(result.runId);
  const preview = readRunPreviewResult(result);
  if (preview !== undefined && !current.envelope.dryRun) throw new Error("terminal-preview-dry-run-required");
  const continuation = current.envelope.continuation === undefined ? undefined : connection.continuation(current.envelope);
  assertReceiptSet(connection, result, current);
  const scope = { result, current, preview, continuation };
  for (const dependency of result.dependencies) {
    if (dependency.state === "child-resolved" || dependency.state === "delegation-resolved") assertResolvedDelegation(connection, scope, dependency, visit);
    else if (dependency.state === "asserted") assertMarkedCheckpoint(connection, scope, dependency);
    else if (dependency.state === "not-run") assertUnrunCheckpoint(connection, scope, dependency);
    else if (dependency.state === "gate-resolved") assertResolvedGate(connection, current, dependency);
    else assertExactCheckpoint(connection, dependency);
  }
}
