import { currentAtomicWriteFixture } from "../helpers/timeline-write-fixture.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../src/rules/write-safety/write-safety.js";
import {
  COMMITTED_OUTCOME,
  LEDGER_PAYLOAD,
  LATER,
  NOW,
  SPAN_OUTBOX_PAYLOAD,
  SUBJECT_PROOF,
  UUID_2,
  UUID_3,
  UUID_6,
} from "./phase1c-contract-fixtures.js";

export function fixtureUuid(tag: string): string {
  const digest = sha256Hex(`hrauto:ledger-fixture:${tag}`);
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `4${digest.slice(13, 16)}`,
    `8${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join("-");
}

export interface LedgerCommitFixture {
  readonly intent: Readonly<Record<string, unknown>>;
  readonly attempt: Readonly<Record<string, unknown>>;
  readonly commit: ReturnType<typeof currentAtomicWriteFixture>;
  readonly confirmedAt: string;
}


type LedgerOverrides = Readonly<{
    confirmedAt?: string;
    system?: string;

    runId?: string;
    workflowId?: string;
    itemId?: string;
    traceId?: string;
    configFingerprint?: string;
    instance?: "prod" | "test";

    proof?: Readonly<{ schemaHash: string; value: unknown }>;
  }>;

export function ledgerCommitFixture(
  index: number,
  overrides: LedgerOverrides = {},
): LedgerCommitFixture {
  const context = ledgerContext(index, overrides);
  const { confirmedAt } = context;
  const { intent, attempt } = ledgerWrites(context);
  const commit = ledgerCommit(context, overrides);
  return { intent, attempt, commit: currentAtomicWriteFixture(commit), confirmedAt };
}

function ledgerContext(index: number, overrides: LedgerOverrides) {
  const suffix = String(index).padStart(2, "0");
  const system = overrides.system ?? "ucpath";
  const confirmedAt = overrides.confirmedAt ?? LATER;
  const runId = overrides.runId ?? UUID_2;
  const workflowId = overrides.workflowId ?? "separation";
  const itemId = overrides.itemId ?? UUID_3;
  const traceId = overrides.traceId ?? "se-120000-2222";
  const proof = overrides.proof ?? LEDGER_PAYLOAD.proof;
  const outcome = { ...COMMITTED_OUTCOME, proof, confirmedAt };

  const bindingProof = Object.freeze({ ...SUBJECT_PROOF, runId });
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const idempotencyKey = `106941${suffix}|termination|2026-08-01`;
  const idempotencyKeyDigest = deriveIdempotencyKeyDigest(system, idempotencyKey);
  const writeIntentId = fixtureUuid(`intent-${suffix}-${system}`);
  const writeAttemptId = fixtureUuid(`attempt-${suffix}-${system}`);

  return { writeIntentId, workflowId, itemId, system, idempotencyKey, idempotencyKeyDigest, writeAttemptId, runId, bindingProof, bindingProofDigest, traceId, proof, confirmedAt, outcome };
}

type LedgerContext = ReturnType<typeof ledgerContext>;

function ledgerWrites({ writeIntentId, workflowId, itemId, system, idempotencyKey, idempotencyKeyDigest, writeAttemptId, runId, bindingProof, bindingProofDigest }: LedgerContext) {
  const intent = Object.freeze({
    writeIntentId,
    workflowId,
    itemId,
    taskId: "ucpath/terminate-person",
    system,
    idempotencyKey,
    idempotencyKeyDigest,
    currentAttemptId: writeAttemptId,
    generation: 1,
    runId,
    runAttempt: 1,
    bindingProof,
    bindingProofDigest,
    fencedAt: NOW,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    status: "attempting",
  });

  const attempt = Object.freeze({
    writeAttemptId,
    writeIntentId,
    generation: 1,
    runId,
    runAttempt: 1,
    leaseId: UUID_6,
    bindingProof,
    bindingProofDigest,
    fencedAt: NOW,
    outcome: { state: "attempting" },
    recordedAt: NOW,
  });

  return { intent, attempt };
}

function ledgerCommit({ system, idempotencyKey, idempotencyKeyDigest, writeIntentId, workflowId, itemId, runId,
  traceId, proof, bindingProofDigest, confirmedAt, outcome }: LedgerContext, overrides: LedgerOverrides) {
  const entry = Object.freeze({
    ...LEDGER_PAYLOAD,
    configFingerprint: overrides.configFingerprint ?? LEDGER_PAYLOAD.configFingerprint,
    instance: overrides.instance ?? LEDGER_PAYLOAD.instance,
    system,
    idempotencyKey,
    idempotencyKeyDigest,
    writeIntentId,
    workflowId,
    itemId,
    runId,
    traceId,
    proof,
    bindingProofDigest,
    confirmedAt,
  });

  const commit = Object.freeze({
    writeIntentId,
    generation: 1,
    completionProof: proof,
    confirmedAt,
    outcome,
    transaction: entry,
    committedSpan: {
      ...SPAN_OUTBOX_PAYLOAD,
      writeIntentId,
      system,
      idempotencyKey,
      idempotencyKeyDigest,
      bindingProofDigest,
      runId,
      traceId,
      workflowId,
      itemId,
      occurredAt: confirmedAt,
      outcome,
    },
  });

  return commit;
}
