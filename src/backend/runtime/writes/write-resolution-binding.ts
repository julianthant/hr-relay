import { cancelledSave } from "../../storage/sqlite/cancelled-save.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";
import { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import type { ParkedWriteCheckTarget } from "../../../rules/commands/commands.js";
import type { WriteResolutionContext } from "../../runs/commands/write-resolution-command.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { WriteBindingStateSchema } from "../../../models/write-safety/write-resolution.js";
import { WriteCommitInputRebuildFailureSchema, WriteCommitInputRebuildError, UnprovedRetiredTargetError, sameContractAndBuild,
  rebuildCommitInput, rebuildPrepareInput, rebuildScope, matchesFencedKey } from "./write-input-rebuild.js";

export type TransactionRuntimeNode = Extract<RuntimeFlowNode, { kind: "transaction" }>;

export type WriteBindingRepositories = Pick<AuthorityRepositories, "runCheckpoints" | "gateResults"> & {
  readonly runs: Pick<AuthorityRepositories["runs"], "get">;
  readonly timelineEvents: Pick<AuthorityRepositories["timelineEvents"], "page">;
  readonly runStateFacts: Pick<AuthorityRepositories["runStateFacts"], "list">;
};

export const WriteResolutionArmSchema = z.enum([
  "recovery-probe",
  "recheck",
  "operator-confirmed-saved",
  "operator-confirmed-absent",
]);
export type WriteResolutionArm = z.infer<typeof WriteResolutionArmSchema>;

export const WriteBindingCheckSchema = z.enum([
  "workflow-identity",
  "descriptor-version",
  "transaction-node",
  "canonical-input",
  "permanent-key-identity",
  "binding-proof-identity",
]);
export type WriteBindingCheck = z.infer<typeof WriteBindingCheckSchema>;

export { WriteCommitInputRebuildError, WriteCommitInputRebuildFailureSchema, rebuildCommitInput, rebuildPrepareInput, rebuildScope, matchesFencedKey };
export type WriteCommitInputRebuildFailure = z.infer<typeof WriteCommitInputRebuildFailureSchema>;

export const WriteBindingCheckResultSchema = z.strictObject({
  check: WriteBindingCheckSchema,

  state: WriteBindingStateSchema,
  detail: z.string().min(1),
  rederiveFailure: WriteCommitInputRebuildFailureSchema.optional(),
});
export type WriteBindingCheckResult = z.infer<typeof WriteBindingCheckResultSchema>;

export type WriteResolutionBinding =
  | Readonly<{
    state: "identical";
    arm: WriteResolutionArm;
    contractFingerprint: string;
    checks: readonly WriteBindingCheckResult[];
    node: TransactionRuntimeNode;
  }>
  | Readonly<{
    state: "compatible";
    arm: WriteResolutionArm;
    storedContractFingerprint: string;
    currentContractFingerprint: string;
    checks: readonly WriteBindingCheckResult[];
    node: TransactionRuntimeNode;
  }>
  | Readonly<{
    state: "incompatible";
    arm: WriteResolutionArm;
    storedContractFingerprint: string;
    currentContractFingerprint: string;
    checks: readonly WriteBindingCheckResult[];

    moved: WriteBindingCheck;
    message: string;
  }>;

export interface WriteResolutionBindingInput {
  readonly arm: WriteResolutionArm;
  readonly descriptor: AnyWorkflowDescriptor;
  readonly run: RunRecord;
  readonly intent: WriteIntentRecord;
  readonly repositories: WriteBindingRepositories;
}

function lookupTransactionNode(
  descriptor: AnyWorkflowDescriptor,
  intent: WriteIntentRecord,
  run: RunRecord,
): TransactionRuntimeNode | undefined {
  const nodeId = intent.status === "observed-present" ? undefined : intent.occurrence?.nodeId;
  const matches = descriptorRuntimeNodes(descriptor).filter((candidate): candidate is TransactionRuntimeNode =>
    candidate.kind === "transaction" && candidate.commit.uses.id === intent.taskId && (nodeId === undefined || nodeId === candidate.id));
  const retired = intent.status === "parked"
    && matches.some(candidate => candidate.commit.uses.writeSafety.idempotency.retiredKeys?.length);
  const preparedAt = "bindingProof" in intent ? intent.bindingProof.afterPrepareSpanPath : undefined;
  const bound = matches.length > 1 || retired
    ? matches.filter(candidate => preparedAt === `${run.envelope.traceId}/${candidate.id}/prepare`) : matches;
  return bound.length === 1 ? bound[0] : undefined;
}

function held(check: WriteBindingCheck, detail: string): WriteBindingCheckResult {
  return WriteBindingCheckResultSchema.parse({ check, state: "held", detail });
}

function moved(
  check: WriteBindingCheck,
  detail: string,
  rederiveFailure?: WriteCommitInputRebuildFailure,
): WriteBindingCheckResult {
  return WriteBindingCheckResultSchema.parse({
    check,
    state: "moved",
    detail,
    ...(rederiveFailure === undefined ? {} : { rederiveFailure }),
  });
}

function skipped(check: WriteBindingCheck, because: WriteBindingCheck): WriteBindingCheckResult {
  return WriteBindingCheckResultSchema.parse({
    check,
    state: "not-evaluated",
    detail: `not evaluated: it needs ${because}, which moved`,
  });
}

const SHORT = 12;
function short(fingerprint: string): string {
  return `${fingerprint.slice(0, SHORT)}…`;
}

export function renderWriteBindingChecks(checks: readonly WriteBindingCheckResult[]): string {
  const label = (result: WriteBindingCheckResult) =>
    result.state === "held" ? "[held] " : result.state === "moved" ? "[MOVED]" : "[skip] ";
  return checks.map((result) => `  ${label(result)} ${result.check} — ${result.detail}`).join("\n");
}

export function evaluateWriteResolutionBinding(input: WriteResolutionBindingInput): WriteResolutionBinding {
  const { arm, descriptor, run, intent } = input;
  const stored = run.envelope.contractFingerprint;
  const current = descriptor.contractFingerprint;

  const sameBuild = sameContractAndBuild(descriptor, run);
  const checks: WriteBindingCheckResult[] = [];

  checks.push(descriptor.id === run.envelope.workflow
    ? held("workflow-identity", `both name workflow ${descriptor.id}`)
    : moved("workflow-identity", `the run is a ${run.envelope.workflow} run and this descriptor is ${descriptor.id}`));

  checks.push(descriptor.version === run.envelope.descriptorVersion
    ? held("descriptor-version", `both are v${String(descriptor.version)}`)
    : moved(
      "descriptor-version",
      `the run was planned under v${String(run.envelope.descriptorVersion)} and this build declares `
      + `v${String(descriptor.version)}; a version bump declares that semantics moved`,
    ));

  const identityHeld = checks.every((result) => result.state === "held");
  const node = identityHeld ? lookupTransactionNode(descriptor, intent, run) : undefined;

  if (!identityHeld) {
    for (const check of ["transaction-node", "canonical-input", "permanent-key-identity", "binding-proof-identity"] as const) {
      checks.push(skipped(check, checks[0]?.state === "moved" ? "workflow-identity" : "descriptor-version"));
    }
    return refuse(arm, stored, current, checks);
  }
  if (node === undefined) {
    checks.push(moved(
      "transaction-node",
      `no transaction node in this build matches the intent's retained target for ${intent.taskId}`,
    ));
    for (const check of ["canonical-input", "permanent-key-identity", "binding-proof-identity"] as const) {
      checks.push(skipped(check, "transaction-node"));
    }
    return refuse(arm, stored, current, checks);
  }
  checks.push(held("transaction-node", `node "${node.id}" still commits ${intent.taskId}`));

  return checkTarget(input, node, checks, sameBuild);
}

function checkTarget(input: WriteResolutionBindingInput, node: TransactionRuntimeNode, checks: WriteBindingCheckResult[], sameBuild: boolean): WriteResolutionBinding {
  const { arm, descriptor, run, intent } = input;
  const stored = run.envelope.contractFingerprint;
  const current = descriptor.contractFingerprint;
  const hasRetiredKeys = (node.commit.uses.writeSafety.idempotency.retiredKeys?.length ?? 0) > 0;
  if (sameBuild && !(intent.status === "parked" && hasRetiredKeys)) {
    for (const check of ["canonical-input", "permanent-key-identity", "binding-proof-identity"] as const) {
      checks.push(held(check, `same contract and same build (${short(run.envelope.buildId)}); nothing could have moved`));
    }
    return Object.freeze({ state: "identical", arm, contractFingerprint: current, checks: Object.freeze(checks), node });
  }

  const currentInputHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  if (currentInputHash !== run.input.parsed.schemaHash) {
    checks.push(moved(
      "canonical-input",
      `the run's input snapshot is bound to canonical schema ${short(run.input.parsed.schemaHash)} and this build `
      + `parses ${short(currentInputHash)}; the stored input would have to be migrated first`,
    ));
    for (const check of ["permanent-key-identity", "binding-proof-identity"] as const) {
      checks.push(skipped(check, "canonical-input"));
    }
    return refuse(arm, stored, current, checks);
  }
  checks.push(held("canonical-input", `both bind canonical schema ${short(currentInputHash)}`));

  const keyCheck = checkKey(input, node);
  checks.push(keyCheck);
  if (keyCheck.state === "moved") {
    checks.push(skipped("binding-proof-identity", "permanent-key-identity"));
    return refuse(arm, stored, current, checks);
  }
  return checkProof(input, node, checks, sameBuild);
}

function checkKey(input: WriteResolutionBindingInput, node: TransactionRuntimeNode): WriteBindingCheckResult {
  const { descriptor, run, intent, arm } = input;
  try {
    rebuildCommitInput(input.repositories, descriptor, node, { run, intent, arm });
  } catch (error) {
    const keyFailure = error instanceof WriteCommitInputRebuildError
      ? error.failure
      : WriteCommitInputRebuildFailureSchema.parse({
        category: "schema-failure",
        evidenceDigest: sha256Hex("commit-input-rebuild-failed"),
      });
    const keyReference = idempotencyKeyDigestReference(intent.idempotencyKeyDigest, hasProtectedTransactionInput(run));
    return moved(
      "permanent-key-identity",
      error instanceof UnprovedRetiredTargetError
        ? `the fenced ${intent.system} ${keyReference} matches a retired rule. The retired key cannot prove the complete original target.`
        + " The intent stays parked for review."
        : `this build cannot re-derive intent ${intent.writeIntentId}'s fenced ${intent.system} ${keyReference} from the exact durable input; `
        + `${keyFailure.category} (evidence ${keyFailure.evidenceDigest.slice(0, 12)}…)`,
      keyFailure,
    );
  }
  return held(
    "permanent-key-identity",
    `this build re-derives the exact fenced ${intent.system} `
    + `${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, hasProtectedTransactionInput(run))} from the run's durable input — the write still names the `
    + "same external transaction",
  );
}

function checkProof(input: WriteResolutionBindingInput, node: TransactionRuntimeNode, checks: WriteBindingCheckResult[], sameBuild: boolean): WriteResolutionBinding {
  const { arm, descriptor, run, intent } = input;
  const stored = run.envelope.contractFingerprint;
  const current = descriptor.contractFingerprint;
  if (!("bindingProof" in intent)) {
    checks.push(moved(
      "binding-proof-identity",
      `intent ${intent.writeIntentId} is ${intent.status} and retains no binding proof; only a fenced attempt resolves`,
    ));
    return refuse(arm, stored, current, checks);
  }
  const proof = intent.bindingProof;
  if (proof.taskId !== intent.taskId || proof.runId !== intent.runId) {
    checks.push(moved(
      "binding-proof-identity",
      `the retained binding proof is bound to task ${proof.taskId} on run ${proof.runId}, but the intent is `
      + `task ${intent.taskId} on run ${intent.runId}`,
    ));
    return refuse(arm, stored, current, checks);
  }
  checks.push(held(
    "binding-proof-identity",
    `the retained ${proof.kind} proof still parses and stays bound to ${intent.taskId} on run ${intent.runId}`,
  ));

  if (sameBuild) {
    return Object.freeze({ state: "identical", arm, contractFingerprint: current, checks: Object.freeze(checks), node });
  }
  return Object.freeze({
    state: "compatible",
    arm,
    storedContractFingerprint: stored,
    currentContractFingerprint: current,
    checks: Object.freeze(checks),
    node,
  });
}

function refuse(
  arm: WriteResolutionArm,
  stored: string,
  current: string,
  checks: readonly WriteBindingCheckResult[],
): WriteResolutionBinding {
  const first = checks.find((result) => result.state === "moved");
  if (first === undefined) throw new Error("a write-resolution refusal must name the check that moved");
  return Object.freeze({
    state: "incompatible",
    arm,
    storedContractFingerprint: stored,
    currentContractFingerprint: current,
    checks: Object.freeze([...checks]),
    moved: first.check,
    message: `refusing ${arm}: ${first.check} moved.\n`
      + `the run was planned under contract closure ${short(stored)} and this build is ${short(current)}, `
      + "so the closure hash alone proves nothing; each named check below was re-verified directly.\n"
      + `${renderWriteBindingChecks(checks)}\n`
      + `restore ${first.check} or re-plan the run — a parked real HR write is never resolved against a `
      + "target this build cannot prove is the same one",
  });
}

export function requireWriteResolutionBinding(
  input: WriteResolutionBindingInput,
): Readonly<{ node: TransactionRuntimeNode; binding: WriteResolutionBinding }> {
  const binding = evaluateWriteResolutionBinding(input);
  if (binding.state === "incompatible") throw new Error(binding.message);
  return Object.freeze({ node: binding.node, binding });
}

export function requireParkedWriteCheckTarget(repositories: WriteBindingRepositories & Pick<AuthorityRepositories, "writeIntents" | "writeAttempts">,
  target: ParkedWriteCheckTarget, descriptor: AnyWorkflowDescriptor | undefined) {
  const run = repositories.runs.get(target.runId), intent = repositories.writeIntents.get(target.writeIntentId);
  const attempt = repositories.writeAttempts.get(target.writeAttemptId);
  if (run === undefined || intent?.status !== "parked" || attempt?.outcome.state !== "parked" || descriptor === undefined) throw new WorkerControlRefusal("parked-check-authority-changed");
  requireParkedRun(run, target, cancelledSave(repositories, run)?.intent.writeIntentId === target.writeIntentId);
  requireParkedIntent(intent, target);
  const wrongAttempt = () => attempt.writeIntentId !== target.writeIntentId || attempt.generation !== target.intentGeneration || attempt.runId !== target.runId
    || attempt.runAttempt !== target.runAttempt || attempt.bindingProofDigest !== target.bindingProofDigest
    || intent.bindingProof.afterPrepareSpanPath !== `${target.traceId}/${target.nodeId}/prepare`;
  if (wrongAttempt()) throw new WorkerControlRefusal("parked-check-authority-changed");
  const { node } = requireWriteResolutionBinding({ arm: "recovery-probe", descriptor, run, intent, repositories });
  if (node.id !== target.nodeId || descriptor.id !== target.workflowId) throw new WorkerControlRefusal("parked-check-node-changed");
  return { run, intent, node, commitInput: rebuildCommitInput(repositories, descriptor, node, { run, intent }) };
}

function requireParkedRun(run: RunRecord, target: ParkedWriteCheckTarget, cancelled: boolean) {
  const held = run.lifecycle.state === "parked-write" && run.lifecycle.writeIntentId === target.writeIntentId
    && run.lifecycle.intentGeneration === target.intentGeneration;
  if ((!held && !cancelled) || run.version !== target.runVersion || run.envelope.workflow !== target.workflowId
    || run.envelope.itemId !== target.itemId || run.envelope.attempt !== target.runAttempt || run.envelope.traceId !== target.traceId
  ) throw new WorkerControlRefusal("parked-check-authority-changed");
}

function requireParkedIntent(intent: Extract<WriteResolutionContext["intent"], { status: "parked" }>, target: ParkedWriteCheckTarget) {
  if (intent.version !== target.intentVersion || intent.generation !== target.intentGeneration || intent.currentAttemptId !== target.writeAttemptId
    || intent.runId !== target.runId || intent.runAttempt !== target.runAttempt || intent.workflowId !== target.workflowId || intent.itemId !== target.itemId
    || intent.bindingProofDigest !== target.bindingProofDigest || intent.idempotencyKeyDigest !== target.occurrenceKeyDigest) throw new WorkerControlRefusal("parked-check-authority-changed");
}
