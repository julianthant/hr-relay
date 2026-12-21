import { rerunEvidenceReader, validateRerunWriteProof, validateRerunTransactionEvidence } from "./rerun.js";
import { RerunRefusedError } from "./rerun-source.js";
import { z } from "zod";
import { RerunValuesRequestSchema, RerunValuesSnapshotSchema, type RerunValuesResponse, type RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { repeatEvidenceDigest } from "../../../models/run/rerun.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { StandaloneOcrCanonicalInput } from "../../../models/workflows/standalone-ocr/input.js";
import { interruptedRetainedSteps, isInterruptedRerunSource } from "./recovery-plan.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { SourceRefused, refuse, readSource, type RerunValuesDependencies, type ValueSource } from "./rerun-value-source.js";
import { childSteps, nodeFacts, type NodeFact } from "./rerun-value-steps.js";
import { readProtection, containsProtected, mappedValues, typedOmissions, projectedInput, type ProtectedSource } from "./rerun-value-input.js";
import { completedStandaloneOcrEvidence, isCompletedStandaloneOcr, verifyInterruptedStandaloneOcrPdf } from "./standalone-ocr-rerun.js";

export function sourceBrowserMode(repositories: AuthorityDatabase["authority"], { envelope }: RunRecord): BrowserPresentationMode | undefined {
  if (envelope.browserMode !== undefined) return envelope.browserMode;
  const settings = repositories.configSnapshots.get(envelope.configSnapshotId);
  if (settings === undefined || settings.fingerprint !== envelope.configFingerprint) return undefined;
  return settings.config.browser.headless ? "headless" : "headed";
}

function committedTransactions({ intents, nodes, run, descriptor, schemaReader, bindings, privateValues }: ProtectedSource, facts: Map<string, NodeFact>) {
  const transactions: RerunValuesSnapshot["transactions"] = [];
  for (const intent of intents) {
    if (intent.status !== "committed") continue;
    const node = nodes.find((candidate) => candidate.kind === "transaction" && "bindingProof" in intent
      && intent.bindingProof.afterPrepareSpanPath === `${run.envelope.traceId}/${candidate.id}/prepare`);
    if (node?.kind !== "transaction" || intent.taskId !== node.commit.uses.id) refuse("source-invalid");
    const step = descriptor.timeline.find((category) => category.nodes.some(({ id }) => id === node.id));
    if (step === undefined) refuse("source-invalid");
    const proof = validateRerunWriteProof(node.commit.uses, intent, schemaReader);
    if (containsProtected(valueFreeProtectedData(proof, bindings), privateValues)) refuse("source-invalid");
    transactions.push({ stepKey: step.key, nodeId: node.id, taskId: intent.taskId, writeIntentId: intent.writeIntentId,
      evidenceDigest: FingerprintSchema.parse(repeatEvidenceDigest(intent, bindings)), disposition: intent.status, filedBySource: true });
    const fact = facts.get(node.id);
    if (fact?.state === "unfinished" && fact.reason === "not-recorded") facts.set(node.id, { nodeId: node.id, state: "completed", reason: "settled-transaction" });
  }
  return transactions;
}

function transactionEvidence(source: ProtectedSource, facts: Map<string, NodeFact>) {
  const { nodes, checkpoints, repositories, descriptor, run, gates, schemaReader, bindings, privateValues } = source;
  const transactions = committedTransactions(source, facts);
  for (const node of nodes) {
    const checkpoint = checkpoints.get(node.id);
    if (node.kind !== "transaction" || checkpoint === undefined || checkpoint.assertion !== undefined) continue;
    const linked = validateRerunTransactionEvidence({ repositories, descriptor, run, node, checkpoint, checkpoints, gates, schemaReader });
    const step = descriptor.timeline.find((category) => category.nodes.some(({ id }) => id === node.id));
    if (step === undefined) refuse("source-invalid");
    for (const intent of linked) {
      if (intent.status !== "committed" && intent.status !== "observed-present") refuse("source-invalid");
      const proof = validateRerunWriteProof(node.commit.uses, intent, schemaReader);
      if (containsProtected(valueFreeProtectedData(proof, bindings), privateValues)) refuse("source-invalid");
      if (!transactions.some((entry) => entry.nodeId === node.id && entry.writeIntentId === intent.writeIntentId)) {
        transactions.push({ stepKey: step.key, nodeId: node.id, taskId: intent.taskId, writeIntentId: intent.writeIntentId,
          evidenceDigest: FingerprintSchema.parse(repeatEvidenceDigest(intent, bindings)), disposition: intent.status, filedBySource: false });
      }
    }
  }
  return transactions;
}

function timelineSteps({ descriptor, older }: ValueSource, facts: ReadonlyMap<string, NodeFact>) {
  const steps = descriptor.timeline.map((step) => {
    const members = step.nodes.map(({ id }) => { const fact = facts.get(id); if (fact === undefined) refuse("source-invalid"); return fact; });
    const state = members.some(({ state }) => state === "failed") ? "failed"
      : members.every(({ state }) => state === "completed") ? "completed" : "unfinished";
    return older ? { key: step.key, state: "unfinished", nodes: members.map(member => ({
      nodeId: member.nodeId, state: "unfinished", reason: "not-recorded",
    })) } : { key: step.key, state, nodes: members };
  });
  return steps;
}

function sourceSpreadsheets(source: ProtectedSource, sourceInput: RerunValuesSnapshot["sourceInput"]) {
  const { run, repositories, descriptor, deps } = source;
  if (isCompletedStandaloneOcr(descriptor, run)) {
    if (sourceInput.state !== "available") refuse("source-invalid");
    return completedStandaloneOcrEvidence(repositories, run, descriptor, deps.verifyOcrRerunPdf).spreadsheets;
  }
  if (descriptor.canonicalInput === StandaloneOcrCanonicalInput && isInterruptedRerunSource(repositories, run)) {
    verifyInterruptedStandaloneOcrPdf(repositories, run, descriptor, deps.verifyOcrRerunPdf);
  }
  return (run.input.workbookReferences ?? []).flatMap((bound) => {
    const { request: picked, snapshot } = parseRunWorkbookReference(bound);
    return snapshot.worksheets.map(({ sheetId }) => ({ typeId: picked.typeId, libraryId: snapshot.libraryId, sheetId }));
  });
}

function projectedValues(source: ProtectedSource): { state: "available"; snapshot: ServedRunProjection<RerunValuesSnapshot> } {
  const { run, descriptor, repositories, request, lifecycle, older } = source;
  const sourceInput = projectedInput(source);
  const spreadsheets = sourceSpreadsheets(source, sourceInput);
  const facts = nodeFacts(source);
  const transactions = transactionEvidence(source, facts);
  const values = mappedValues(source, facts);
  const steps = timelineSteps(source, facts);
  const { children, failedMembers } = childSteps(source);
  const typed = typedOmissions(source);
  const browserMode = sourceBrowserMode(repositories, run);
  const retainedSteps = !older && isInterruptedRerunSource(repositories, run) && run.envelope.parent === undefined
    ? interruptedRetainedSteps(repositories, descriptor, run) : undefined;
  return { state: "available", snapshot: serveRunProjection(RerunValuesSnapshotSchema, {
    sourceInput,
    source: { runId: request.runId, version: run.version, workflow: descriptor.id,
      descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint, outcome: lifecycle.outcome,
      dryRun: run.envelope.dryRun, priority: run.envelope.priority, ...(browserMode === undefined ? {} : { browserMode }) },
    ...(spreadsheets.length === 0 ? {} : { spreadsheets }),
    steps, values, transactions, ...(retainedSteps === undefined ? {} : { retainedSteps }),
    ...(children.length === 0 ? {} : { children }),
    ...(failedMembers.length === 0 ? {} : { failedMembers }),
    ...(typed.length === 0 ? {} : { typed }),
  }, run, id => repositories.runs.get(id)) };
}

export function readRerunValues(deps: RerunValuesDependencies, input: unknown): Extract<RerunValuesResponse, { state: "refused" }>
  | { state: "available"; snapshot: ServedRunProjection<RerunValuesSnapshot> } {
  const request = RerunValuesRequestSchema.parse(input);
  try {
    const schemaReader = rerunEvidenceReader(deps.database.runLifecycle?.evidenceSchemaHash.bind(deps.database.runLifecycle));
    return deps.database.withAuthorityReadSnapshot(() => projectedValues(readProtection(readSource(deps, request, schemaReader))));
  } catch (error) {
    if (error instanceof RerunRefusedError || error instanceof RunContinuationRefusedError) return { state: "refused", code: "source-invalid" };
    if (error instanceof SourceRefused) return { state: "refused", code: error.code };
    if (error instanceof z.ZodError || error instanceof SyntaxError) return { state: "refused", code: "source-invalid" };
    throw error;
  }
}

export type { RerunValuesDependencies } from "./rerun-value-source.js";
