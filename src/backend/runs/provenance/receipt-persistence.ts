import type { ConfirmationPublication } from "../../../models/events/confirmed-operation.js";
import type { OcrApprovedSnapshot } from "../../../models/ocr/review.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { RunResultRecordSchema, type RunResultRecord } from "../../../models/run/result.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { OperatorGateResultRecord } from "../../../models/workflow/gates.js";
import type { TransactionOutcome, WriteAttemptRecord, WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

/* ── inputs ──────────────────────────────────────────────────────────────── */

export interface ReceiptWriteEvidence {
  readonly intent: WriteIntentRecord;
  readonly attempts: readonly WriteAttemptRecord[];
}

export type ReadConfirmedWrite = (writeIntentId: string) => Pick<ConfirmationPublication, "checkpoint" | "ledger"> | undefined;
type ReusedReceiptWrite = Readonly<{ intent: WriteIntentRecord; publication: ConfirmationPublication }>;
type ReadReusedWrite = (writeIntentId: string) => ReusedReceiptWrite | undefined;

export interface ReceiptBuildInput {
  readonly readConfirmedWrite?: ReadConfirmedWrite;
  readonly readReusedWrite?: ReadReusedWrite;
  readonly schemaReader?: EvidenceSchemaReader;
  readonly settlementVersion?: number;
  readonly descriptor: AnyWorkflowDescriptor;
  /** The TERMINAL run record. A non-terminal run has no settled verdict. */
  readonly run: unknown;
  /** Present exactly when the run ended `done`. */
  readonly result?: unknown;
  /** Present exactly when the run ended `failed`. */
  readonly failure?: unknown;
  /** Every checkpoint row for the run's logical item, any attempt. */
  readonly checkpoints: readonly unknown[];
  /** Every write intent this run fenced, with its attempt rows. */
  readonly writes?: readonly ReceiptWriteEvidence[];

  readonly gateResults?: readonly unknown[];
  readonly continuedGateResults?: readonly unknown[];
  readonly delegations?: readonly unknown[];
  readonly authenticateSnapshotApproval?: (gate: OperatorGateResultRecord) => OcrApprovedSnapshot;
}

export type ReceiptComposition = RunEvidenceReceipt["composition"];
export const LATEST_RECEIPT_COMPOSITION = 5 satisfies ReceiptComposition;

/* ── persistence ─────────────────────────────────────────────────────────── */

/** What the ensure step needs from authority. Reads only, plus the one insert. */
export interface EvidenceReceiptStore {
  readonly readConfirmedWrite?: ReadConfirmedWrite;
  readonly readReusedWrite?: ReadReusedWrite;
  readonly schemaReader?: EvidenceSchemaReader;
  refreshedSettlementVersion?(runId: string): number | undefined;
  getRun(runId: string): unknown;
  getResult(runId: string): unknown;
  getFailure(failureId: string): unknown;
  listCheckpointsByRun(runId: string): readonly unknown[];
  listWritesByRun(runId: string): readonly ReceiptWriteEvidence[];

  listGateResultsByRun(runId: string): readonly unknown[];
  listContinuedGateResultsByRun?(runId: string): readonly unknown[];
  readonly listDelegationsByRun?: (runId: string, retained?: RunResultRecord) => readonly unknown[];
  readonly authenticateSnapshotApproval?: ReceiptBuildInput["authenticateSnapshotApproval"];
  findReceiptByRun(runId: string): unknown;
  insertReceipt(receipt: unknown): Readonly<{ state: "inserted" | "existing"; record: RunEvidenceReceipt }>;
}

export type EnsureReceiptOutcome = Readonly<{
  state: "derived" | "existing";
  receipt: RunEvidenceReceipt;
}>;

export class ReceiptWriteCompletionAuthorityUnavailableError extends Error {
  constructor() {
    super("receipt-write-completion-authority-unavailable");
    this.name = "ReceiptWriteCompletionAuthorityUnavailableError";
  }
}

export function readReusedReceiptWrite(read: ReadReusedWrite | undefined, record: RunCheckpointRecord, taskId: string): ReusedReceiptWrite | undefined {
  const link = record.output.reusedWrite;
  if (link === undefined) return undefined;
  const write = read?.(link.writeIntentId);
  if (write?.intent.status !== "committed" || write.intent.taskId !== taskId || write.intent.writeIntentId !== link.writeIntentId
    || write.publication.timeline.eventId !== link.publicationEventId) throw new ReceiptWriteCompletionAuthorityUnavailableError();
  return write;
}

export function findReceiptWriteByTask(writes: readonly ReceiptWriteEvidence[], runId: string,
  nodeId: string, taskId: string): ReceiptWriteEvidence | undefined {
  const matchingWrites = writes.filter(entry => entry.intent.taskId === taskId);
  if (matchingWrites.length > 1) {
    throw new Error(
      `run ${runId} supplies ${matchingWrites.length} write intents for commit contract `
      + `${taskId} (${matchingWrites.map(entry => entry.intent.writeIntentId).join(", ")}); `
      + `the checkpoint for node "${nodeId}" names no intent id, so the fence identity cannot be `
      + "attributed to one of them — refusing to guess which intent proved this write",
    );
  }
  return matchingWrites[0];
}

export function matchesReceiptWriteOwner(intent: WriteIntentRecord, envelope: RunRecord["envelope"], outcome: TransactionOutcome): boolean {
  return intent.workflowId === envelope.workflow && intent.itemId === envelope.itemId
    && (intent.status === "observed-present" || (intent.status === "committed" && outcome.proofSource === "durable-intent")
      || (intent.runId === envelope.runId && intent.runAttempt === envelope.attempt));
}

export function findHistoricalReceiptWrite(writes: readonly ReceiptWriteEvidence[], taskId: string,
  envelope: RunRecord["envelope"], outcome: TransactionOutcome): ReceiptWriteEvidence {
  const matching = writes.filter(({ intent }) => intent.taskId === taskId && matchesReceiptWriteOwner(intent, envelope, outcome));
  const [write] = matching;
  if (matching.length === 1 && write !== undefined) return write;
  if (write === undefined && outcome.disposition === "already-present") throw new ReceiptWriteCompletionAuthorityUnavailableError();
  throw new Error("receipt-write-owner-conflict");
}

export function ensureReceiptFromStore(
  store: EvidenceReceiptStore,
  descriptor: AnyWorkflowDescriptor,
  runId: string,
  deriveReceipt: (input: ReceiptBuildInput, composition: ReceiptComposition, retained?: RunEvidenceReceipt) =>
    Readonly<{ receipt: RunEvidenceReceipt }>,
): EnsureReceiptOutcome {
  const run = RunRecordSchema.parse(store.getRun(runId));
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal") {
    throw new Error(`run ${runId} is ${lifecycle.state}; only a terminal run has a receipt`);
  }
  if (lifecycle.outcome === "interrupted") throw new Error(`run ${runId} ended interrupted; recovery has not admitted a final receipt`);
  const existingRaw: unknown = store.findReceiptByRun(runId);
  const existing = existingRaw === undefined || existingRaw === null
    ? undefined
    : RunEvidenceReceiptSchema.parse(existingRaw);
  const result = store.getResult(runId);
  const citeDelegations = existing !== undefined || (lifecycle.outcome === "done" && run.envelope.continuation !== undefined);
  const composition = existing?.composition ?? LATEST_RECEIPT_COMPOSITION;
  const { receipt: derived } = deriveReceipt({
    ...(existing === undefined || store.readConfirmedWrite === undefined ? {} : { readConfirmedWrite: store.readConfirmedWrite }),
    ...(store.readReusedWrite === undefined ? {} : { readReusedWrite: store.readReusedWrite }),
    ...(store.schemaReader === undefined ? {} : { schemaReader: store.schemaReader }),
    descriptor,
    run,
    result,
    ...(store.refreshedSettlementVersion === undefined ? {} : { settlementVersion: store.refreshedSettlementVersion(runId) }),
    ...(lifecycle.failureId === undefined ? {} : { failure: store.getFailure(lifecycle.failureId) }),
    checkpoints: store.listCheckpointsByRun(runId),
    writes: store.listWritesByRun(runId),
    gateResults: store.listGateResultsByRun(runId),
    continuedGateResults: store.listContinuedGateResultsByRun?.(runId),
    ...(store.listDelegationsByRun === undefined ? {} : { delegations: store.listDelegationsByRun(runId, citeDelegations ? RunResultRecordSchema.parse(result) : undefined) }),
    ...(store.authenticateSnapshotApproval === undefined ? {} : { authenticateSnapshotApproval: store.authenticateSnapshotApproval }),
  }, composition, existing);
  const stored = store.insertReceipt(derived);
  return Object.freeze({
    state: stored.state === "inserted" ? "derived" : "existing",
    receipt: stored.record,
  });
}
