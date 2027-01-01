import { OcrReviewRecordSchema } from "../../../../src/models/ocr/review-record.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest } from "../../../../src/models/ocr/review.js";
import { z } from "zod";
import { AdmittedRecordSchema } from "../../../../src/models/ocr/extraction.js";
import { EidSchema, StableRecordIdSchema } from "../../../../src/rules/identity/ids.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineServiceStore } from "../../../../src/workflow-kit/task-registry.js";
import { ocrStore } from "../../../../src/backend/processing/ocr/task-registry.js";
import { readApprovedOcrSnapshotTask } from "../../../../src/backend/processing/ocr/tasks/read-approved-snapshot.js";
import { OcrApprovalReadRequestSchema } from "../../../../src/models/processing/ocr/approved-snapshot.js";
import { ReadApprovedOcrRecord } from "../../../../src/models/processing/ocr/read-approved-record.js";
import { ReadApprovedOcrSnapshot } from "../../../../src/models/processing/ocr/read-approved-snapshot.js";
import { runClaim,type RunRecord } from "../../../../src/models/run/record.js";
import { delegationEvidenceOutput } from "../../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { childRunOutcomeSchema } from "../../../../src/models/workflow/graph.js";
import { ApprovedOcrRecordInputSchema } from "../../../../src/models/workflows/ocr/approved-record.js";
import { OcrWorkflowResultSchema } from "../../../../src/models/workflows/ocr/result.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { descriptorRuntimeNodes,type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { OcrReviewRefusedError,type ApprovedOcrRecordReader } from "../../../../src/backend/processing/ocr/review-authority.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { readDelegationEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { authenticateOcrOperator,readOcrReviewAuthority,readOcrSnapshotsAuthority } from "../../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import type { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

const originalRecord = z.strictObject({ recordId: StableRecordIdSchema, fields: AdmittedRecordSchema,
  assertedEid: EidSchema.nullable(), discarded: z.boolean() });
export const originalSnapshotOutput = z.strictObject({ snapshot: OcrApprovedSnapshotSchema.safeExtend({ records: z.array(originalRecord).min(1) }) });
const { __sealed: _snapshotSeal, ...snapshotSpec } = ReadApprovedOcrSnapshot;
const retainedSnapshotOutput = z.strictObject({ snapshot: OcrApprovedSnapshotSchema.safeExtend({ records: z.array(
    OcrReviewRecordSchema.omit({ provenance: true }).required({ contactAddress: true }),
  ).min(1) }) });
export const retainedSnapshotContract = defineTaskContract({ ...snapshotSpec,
  output: retainedSnapshotOutput, example: retainedSnapshotOutput.parse(snapshotSpec.example) });
export const retainedSnapshotStore = defineServiceStore("ocr", { ...ocrStore.tasks,
  readApprovedSnapshot: defineTask(retainedSnapshotContract, { sessions: [],
    async run(args) { return retainedSnapshotContract.output.parse(await readApprovedOcrSnapshotTask.impl.run(args)); } }),
});

type ReaderDeps = Readonly<{
  database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot">; reader: Pick<RunRecordService, "read">; run: RunRecord;
  assertCurrent(): void; resolveDescriptor(workflowId: string): AnyWorkflowDescriptor | undefined;
  snapshotContract?: typeof retainedSnapshotContract;
}>;

type ApprovalQuery = z.output<typeof OcrApprovalReadRequestSchema>;
type ApprovalTask = typeof ReadApprovedOcrSnapshot | typeof ReadApprovedOcrRecord | typeof retainedSnapshotContract;

function consumer(deps: ReaderDeps, task: ApprovalTask) {
  const found = deps.reader.read(deps.run.envelope.runId), capturedClaim = runClaim(deps.run);
  if (found.state !== "present" || found.disposition !== "live" || capturedClaim === undefined) throw new OcrReviewRefusedError();
  const current = found.run, claim = runClaim(current), descriptor = deps.resolveDescriptor(current.envelope.workflow);
  if (current.lifecycle.state !== "running" || current.cancelRequested === true || claim === undefined
    || claim.workerId !== capturedClaim.workerId || claim.claimGeneration !== capturedClaim.claimGeneration
    || !same(current.envelope, deps.run.envelope) || !same(current.input, deps.run.input)
    || descriptor === undefined || descriptor.version !== current.envelope.descriptorVersion
    || descriptor.contractFingerprint !== current.envelope.contractFingerprint) throw new OcrReviewRefusedError();
  checkExecutingTask(current, descriptor, task);
  authenticateOcrOperator(deps.database.authority, deps.reader, current);
  return { current, descriptor };
}

function checkExecutingTask(current: RunRecord, descriptor: AnyWorkflowDescriptor, task: ApprovalTask) {
  const executing = descriptorRuntimeNodes(descriptor).find(node => node.id === (current.lifecycle.state === "running" ? current.lifecycle.currentNodeId : undefined));
  if (executing?.kind !== "task" || executing.uses.id !== task.id || executing.uses.effect !== task.effect
    || executing.uses.providers === undefined || !same(executing.uses.providers, task.providers)
    || deriveSchemaHash(executing.uses.input, "input") !== deriveSchemaHash(task.input, "input")
    || deriveSchemaHash(executing.uses.output, "output") !== deriveSchemaHash(task.output, "output")) throw new OcrReviewRefusedError();
}

export function createRetainedApprovedRecordReader(deps: ReaderDeps): Pick<ApprovedOcrRecordReader, "readSnapshot" | "readRecord"> {
  function read<T>(operation: () => T): T {
    deps.assertCurrent();
    const result = deps.database.withAuthorityReadSnapshot(operation);
    deps.assertCurrent();
    return result;
  }
  return Object.freeze({
    readSnapshot: (approval: z.output<typeof ReadApprovedOcrSnapshot.input>) => read(() => {
      const value = selected(deps, { kind: "snapshot", approval });
      return ReadApprovedOcrSnapshot.output.parse({ snapshot: value }).snapshot;
    }),
    readRecord: (query: z.output<typeof OcrApprovalReadRequestSchema> & { kind: "record" }) => read(() => {
      const value = selected(deps, query);
      return ReadApprovedOcrRecord.output.parse({ record: value }).record;
    }),
  });
}

function approvalOwner(deps: ReaderDeps, query: ApprovalQuery, current: RunRecord, descriptor: AnyWorkflowDescriptor) {
  let owner = current, ownerDescriptor = descriptor;
  if (query.kind === "record") {
    const parent = current.envelope.parent === undefined ? undefined : deps.reader.read(current.envelope.parent.runId);
    if (parent?.state !== "present" || parent.disposition !== "live") throw new OcrReviewRefusedError();
    const producer = deps.resolveDescriptor(parent.run.envelope.workflow);
    if (producer === undefined || producer.version !== parent.run.envelope.descriptorVersion
      || producer.contractFingerprint !== parent.run.envelope.contractFingerprint
      || descriptorRuntimeNodes(producer).filter(node => node.kind === "child-run" && node.edgeId === current.envelope.parent?.edgeId
        && node.target.id === current.envelope.workflow && node.cardinality === "many" && node.await === "terminal").length !== 1) {
      throw new OcrReviewRefusedError();
    }
    owner = parent.run; ownerDescriptor = producer;
  }
  return { owner, ownerDescriptor };
}

function checkDelegation(deps: ReaderDeps, query: ApprovalQuery, owner: RunRecord, ownerDescriptor: AnyWorkflowDescriptor) {
  const edges = descriptorRuntimeNodes(ownerDescriptor).filter(node => node.kind === "child-run" && node.target.id === "ocr"
    && node.cardinality === "one" && node.await === "terminal" && node.join === "one");
  if (edges.length !== 1 || edges[0] === undefined) throw new OcrReviewRefusedError();
  const evidence = readDelegationEvidence(deps.database.authority, owner.envelope.runId, String(edges[0].id));
  const output = delegationEvidenceOutput(evidence, OcrWorkflowResultSchema);
  const parsedChild = childRunOutcomeSchema(OcrWorkflowResultSchema).safeParse(output);
  if (!parsedChild.success) throw new OcrReviewRefusedError();
  const child = parsedChild.data;
  if (child.state !== "done" || child.runId !== query.approval.sourceRunId || !same(child.output.approvedSnapshot, query.approval)) {
    throw new OcrReviewRefusedError();
  }
}

function approvedSnapshot(deps: ReaderDeps, query: ApprovalQuery) {
  const review = readOcrReviewAuthority(deps.database.authority, deps.reader, query.approval.sourceRunId);
  if (review === undefined || review.revision.revision !== query.approval.revision
    || deps.resolveDescriptor(review.run.envelope.workflow)?.contractFingerprint !== review.run.envelope.contractFingerprint) throw new OcrReviewRefusedError();
  const snapshot = readOcrSnapshotsAuthority(deps.database.authority, review).find(snapshot => snapshot.snapshotId === query.approval.snapshotId);
  if (snapshot === undefined || snapshot.reviewDigest !== review.digest || ocrSnapshotDigest(snapshot) !== query.approval.digest) throw new OcrReviewRefusedError();
  return snapshot;
}

function selected(deps: ReaderDeps, query: ApprovalQuery) {
  const { current, descriptor } = consumer(deps, query.kind === "snapshot" ? deps.snapshotContract ?? ReadApprovedOcrSnapshot : ReadApprovedOcrRecord);
  const { owner, ownerDescriptor } = approvalOwner(deps, query, current, descriptor);
  checkDelegation(deps, query, owner, ownerDescriptor);
  const snapshot = approvedSnapshot(deps, query);
  if (query.kind === "snapshot") return snapshot;
  const parsedInput = descriptor.canonicalInput.safeParse(current.input.parsed.value);
  if (!parsedInput.success) throw new OcrReviewRefusedError();
  const canonical: unknown = parsedInput.data;
  if (typeof canonical !== "object" || canonical === null) throw new OcrReviewRefusedError();
  const approval: unknown = Reflect.get(canonical, "approval"), approvedRecord: unknown = Reflect.get(canonical, "record");
  const parsedMember = ApprovedOcrRecordInputSchema.safeParse({ approval, record: approvedRecord });
  if (!parsedMember.success) throw new OcrReviewRefusedError();
  const member = parsedMember.data;
  const record = snapshot.records.find(record => record.recordId === query.recordId);
  if (record === undefined || query.recordId !== member.record.recordId || !same(member.approval, query.approval) || !same(member.record, record)) {
    throw new OcrReviewRefusedError();
  }
  return record;
}
