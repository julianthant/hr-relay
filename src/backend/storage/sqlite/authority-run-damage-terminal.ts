import type { z } from "zod";
import { completionFromAuthorization } from "../../../models/run/completion.js";
import { deriveCheckpointProvenanceDigest, RunResultRecordSchema, type RunResultRecord } from "../../../models/run/result.js";
import { RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { commandFromRow } from "./command-record-row.js";
import { nativeOrdinaryRecordFromRow, type CheckpointDamage } from "./native-record-row.js";
import { containsReference } from "./native-run-deletion.js";
import { runRecordFromRow } from "./run-record-row.js";
import { CanonicalSuccessTerminalizeRequestSchema } from "./run-store-contracts.js";

type Owner = CheckpointDamage["owner"];
type Row = Record<string, unknown>;
type LifecycleCommand = z.infer<typeof RunLifecycleCommandRecordSchema>;
type ResolvedDependency = Extract<RunResultRecord["dependencies"][number], { state: "resolved" }>;
export type TerminalEvidence = { runs: Row[]; checkpoints: Row[]; results: Row[]; commands: Row[]; audits: Row[] };

function unproved(reason: string) {
  return new Error(`checkpoint-damage-terminal-${reason}`);
}

function text(row: Row, column: string) {
  const value = row[column];
  if (typeof value !== "string") throw unproved(`${column}-unreadable`);
  return value;
}

function names(value: unknown, owner: Owner) {
  return containsReference(value, [owner], owner.runId);
}

function only(rows: readonly Row[], reason: string) {
  const [row, ...rest] = rows;
  if (row === undefined || rest.length > 0) throw unproved(reason);
  return row;
}

export function isTerminalChainTable(table: string) {
  return table === "run_results" || table === "commands" || table === "command_audits";
}

export function emptyTerminalEvidence(): TerminalEvidence {
  return { runs: [], checkpoints: [], results: [], commands: [], audits: [] };
}

export function collectTerminalEvidence(evidence: TerminalEvidence, owner: Owner, table: string, row: Row) {
  if (table === "runs" && row.id === owner.runId) evidence.runs.push(row);
  else if (table === "run_checkpoints" && row.run_id === owner.runId && row.workflow === owner.workflowId && row.item_id === owner.itemId
    && row.node_id === owner.nodeId && row.attempt === owner.attempt && row.claim_generation === owner.claimGeneration) evidence.checkpoints.push(row);
  else if (table === "run_results" && row.run_id === owner.runId) evidence.results.push(row);
  else if (table === "commands" && row.family === "run-lifecycle" && row.target_id === owner.runId) evidence.commands.push(row);
}

function assertStoredCheckpoint(evidence: TerminalEvidence, owner: Owner, dependency: ResolvedDependency) {
  const stored = RunCheckpointRecordSchema.parse(JSON.parse(text(only(evidence.checkpoints, "checkpoint-count"), "payload_json")));
  const { workflowId, itemId, attempt, claimGeneration, runId } = stored;
  if (canonicalJsonStringify(dependency.checkpoint) !== canonicalJsonStringify({ workflowId, itemId, attempt, claimGeneration, runId })
    || stored.nodeId !== owner.nodeId || stored.writtenAt !== owner.writtenAt
    || dependency.descriptorVersion !== stored.descriptorVersion || dependency.contractFingerprint !== stored.contractFingerprint
    || dependency.implFingerprint !== stored.implFingerprint || dependency.provenanceDigest !== deriveCheckpointProvenanceDigest(stored.provenance)
    || dependency.operationSources !== undefined || stored.output.reusedWrite !== undefined || stored.operationSources !== undefined)
    throw unproved("checkpoint-mismatch");
}

function readResult(evidence: TerminalEvidence, owner: Owner, row: Row) {
  const run = only(evidence.runs, "run-count");
  const result = RunResultRecordSchema.parse(nativeOrdinaryRecordFromRow("run_results", row));
  if (run.state !== "terminal" || run.outcome !== "done" || result.runId !== owner.runId || result.workflowId !== owner.workflowId
    || result.attempt !== owner.attempt || result.descriptorVersion !== run.descriptor_version
    || result.contractFingerprint !== run.contract_fingerprint) throw unproved("result-owner");
  const [hit, ...rest] = result.dependencies.filter(dependency => names(dependency, owner));
  if (hit === undefined || rest.length > 0 || hit.state !== "resolved" || hit.nodeId !== owner.nodeId
    || names({ ...result, dependencies: [] }, owner) || names(JSON.parse(text(row, "terminal_run_json")), owner)) throw unproved("result-reference");
  assertStoredCheckpoint(evidence, owner, hit);
  return result;
}

function storedCompletion(evidence: TerminalEvidence) {
  const completion = runRecordFromRow(only(evidence.runs, "run-count")).completion;
  if (completion?.kind !== "done") throw unproved("completion");
  return completion;
}

function readCommand(evidence: TerminalEvidence, owner: Owner, result: RunResultRecord, settlementVersion: number) {
  const row = only(evidence.commands.filter(candidate => RunLifecycleCommandRecordSchema.parse(commandFromRow(candidate)).operation === "terminalize"),
    "command-count");
  const command = RunLifecycleCommandRecordSchema.parse(commandFromRow(row));
  const request = CanonicalSuccessTerminalizeRequestSchema.parse(command.request);
  const completion = storedCompletion(evidence);
  if (row.state !== "succeeded" || command.fence.kind !== "terminal" || command.fence.claimGeneration !== owner.claimGeneration
    || command.fence.workerId !== request.terminal.authorization.claim.workerId
    || canonicalJsonStringify(completionFromAuthorization(request.terminal.authorization)) !== canonicalJsonStringify(completion)
    || command.fence.expectedVersion + 1 !== settlementVersion || request.terminal.authorization.claim.claimGeneration !== owner.claimGeneration
    || canonicalJsonStringify(request.terminal.result) !== canonicalJsonStringify(result)
    || names({ ...request, terminal: { ...request.terminal, result: null } }, owner)) throw unproved("command");
  return { row, command };
}

function readAudit(evidence: TerminalEvidence, owner: Owner, linked: Readonly<{ row: Row; command: LifecycleCommand }>, settlementVersion: number) {
  const row = only(evidence.audits.filter(candidate => candidate.command_id === linked.command.commandId), "audit-count");
  const audit = RunLifecycleCommandAuditRecordSchema.parse(nativeOrdinaryRecordFromRow("command_audits", row));
  const canonical = canonicalJsonStringify(audit);
  if (row.id !== audit.auditId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(linked.command)
    || audit.result.kind !== "run" || audit.result.runId !== owner.runId || audit.result.appliedVersion !== settlementVersion
    || audit.result.terminal !== undefined || linked.row.outcome_json !== canonical
    || canonicalJsonStringify(JSON.parse(text(row, "payload_json"))) !== canonical) throw unproved("audit");
  return row;
}

function readChain(evidence: TerminalEvidence, owner: Owner) {
  const resultRow = only(evidence.results, "result-count");
  const settlementVersion = resultRow.settlement_version;
  if (typeof settlementVersion !== "number") throw unproved("settlement-unreadable");
  const result = readResult(evidence, owner, resultRow);
  const command = readCommand(evidence, owner, result, settlementVersion);
  const audit = readAudit(evidence, owner, command, settlementVersion);
  return [["run_results", resultRow], ["commands", command.row], ["command_audits", audit]] as const;
}

export function terminalChainKey(table: string, row: Row) {
  return `${table}:${text(row, "id")}`;
}

export function proveOwnTerminalChain(evidence: TerminalEvidence, owner: Owner) {
  try {
    const rows = readChain(evidence, owner);
    return {
      keys: new Set(rows.map(([table, row]) => terminalChainKey(table, row))),
      identity: sha256Hex(canonicalJsonStringify(rows.map(([table, row]) => ({ table, row })))),
    };
  } catch (cause) { throw new Error("checkpoint-damage-terminal-chain-unproved", { cause }); }
}
