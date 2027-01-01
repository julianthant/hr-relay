import { validateConfirmationPublication, type ConfirmationPublication } from "../../models/events/confirmed-operation.js";
import type { RunRecord } from "../../models/run/record.js";
import { OnbaseImportOutputSchema, OnbaseSavedDocumentSchema, OnbaseTargetSchema, onbaseImportKey } from "../../models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../models/systems/onbase/upload-import.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../models/workflows/onbase/input.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { WriteIntentRecord } from "../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

export type RelayFilingEvidence = Readonly<{ state: "found" | "uncertain" | "failed"; run: RunRecord }>;
type FilingRepositories = Readonly<{
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listByRun" | "getPublication">;
  runCheckpoints: Pick<AuthorityRepositories["runCheckpoints"], "get">;
}>;

const STRENGTH = { failed: 1, uncertain: 2, found: 3 } as const;
type FilingInput = ReturnType<typeof OnbaseWorkflowCanonicalInputSchema.parse>;
type Committed = Extract<WriteIntentRecord, { status: "committed" }>;

function validTarget(repositories: FilingRepositories, run: RunRecord, intent: Committed, targetContext: Readonly<{ input: FilingInput; claimGeneration: number }>): boolean {
  const { envelope } = run, { input, claimGeneration } = targetContext;
  const checkpoint = repositories.runCheckpoints.get({ workflowId: envelope.workflow, itemId: envelope.itemId,
    runId: envelope.runId, attempt: envelope.attempt, nodeId: "source-page", claimGeneration });
  if (checkpoint === undefined || checkpoint.assertion !== undefined || checkpoint.runId !== envelope.runId
    || checkpoint.attempt !== envelope.attempt || checkpoint.nodeId !== "source-page"
    || checkpoint.workflowId !== envelope.workflow || checkpoint.itemId !== envelope.itemId
    || checkpoint.claimGeneration !== claimGeneration || Date.parse(checkpoint.writtenAt) > Date.parse(intent.fencedAt)
    || checkpoint.output.schemaHash !== deriveSchemaHash(OnbaseTargetSchema, "output")) return false;
  return matchesTarget(checkpoint.output.value, intent, input);
}

function matchesTarget(value: unknown, intent: Committed, input: FilingInput): boolean {
  const target = OnbaseTargetSchema.safeParse(value), saved = OnbaseSavedDocumentSchema.safeParse(intent.completionProof.value);
  return target.success && saved.success && target.data.ucpathId === input.ucpathId
    && target.data.document.bytes === input.document.bytes && target.data.document.id === input.document.id && onbaseImportKey(target.data) === onbaseImportKey(input)
    && saved.data.ucpathId === input.ucpathId && saved.data.pageSha256 === target.data.pageSha256;
}

function matchesSubmittedOutput(outcome: ConfirmationPublication["span"]["outcome"], saved: unknown): boolean {
  const output = OnbaseImportOutputSchema.safeParse(outcome.output.value);
  return output.success && outcome.output.schemaHash === deriveSchemaHash(OnbaseImportOutputSchema, "output")
    && canonicalJsonStringify(output.data.savedDocument) === canonicalJsonStringify(saved);
}

function matchesBinding(intent: Committed): boolean {
  const proof = intent.bindingProof;
  return proof.kind === "subject-match" && proof.runId === intent.runId
    && proof.attempt === intent.runAttempt && proof.taskId === intent.taskId;
}

function submittedState(repositories: FilingRepositories, run: RunRecord, intent: Committed, input: FilingInput): RelayFilingEvidence["state"] {
  const saved = OnbaseSavedDocumentSchema.safeParse(intent.completionProof.value);
  if (!saved.success || saved.data.ucpathId !== input.ucpathId
    || intent.completionProof.schemaHash !== deriveSchemaHash(OnbaseSavedDocumentSchema, "output")) return "failed";
  const publication = repositories.writeIntents.getPublication(intent.writeIntentId);
  if (publication === undefined) return "uncertain";
  const { ledger, checkpoint, span } = validateConfirmationPublication(intent, publication);
  if (ledger.proofSource !== "normal-output") return "uncertain";
  if (ledger.completionKind !== "upload-verify" || ledger.traceId !== run.envelope.traceId
    || checkpoint.nodeId !== "import-document" || checkpoint.assertion !== undefined
    || !matchesBinding(intent)) return "failed";
  if (!matchesSubmittedOutput(span.outcome, saved.data)) return "failed";
  return validTarget(repositories, run, intent, { input, claimGeneration: checkpoint.claimGeneration }) ? "found" : "uncertain";
}

function intentState(repositories: FilingRepositories, run: RunRecord, intent: WriteIntentRecord, input: FilingInput): RelayFilingEvidence["state"] | undefined {
  if (intent.taskId !== OnbaseCommitImport.id) return undefined;
  if (intent.status === "observed-present") return "uncertain";
  const { envelope } = run;
  if (intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt || intent.itemId !== envelope.itemId
    || intent.workflowId !== envelope.workflow || intent.system !== "onbase" || intent.idempotencyKey !== onbaseImportKey(input)) return "failed";
  if (intent.status === "committed") {
    try { return submittedState(repositories, run, intent, input); }
    catch { return "failed"; }
  }
  return intent.status === "retryable" ? undefined : "uncertain";
}

function filingInput(run: RunRecord): FilingInput | undefined {
  if (run.envelope.workflow !== "onbase" || run.envelope.dryRun || hasProtectedSubject(run.input.parsed.protectedBindings)) return undefined;
  const input = OnbaseWorkflowCanonicalInputSchema.safeParse(run.input.parsed.value);
  if (!input.success) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  return input.data;
}

export function readRelayFilingEvidence(runs: readonly RunRecord[], repositories: FilingRepositories,
  eids: ReadonlySet<string>): ReadonlyMap<string, RelayFilingEvidence> {
  const evidence = new Map<string, RelayFilingEvidence>();
  for (const run of runs) {
    const input = filingInput(run);
    if (input === undefined || !eids.has(input.ucpathId)) continue;
    const intents = repositories.writeIntents.listByRun(run.envelope.runId);
    if (intents.length === 0 && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done"
      && !run.envelope.stepOmissions?.some(({ step }) => step === "import-document") && evidence.get(input.ucpathId)?.state !== "found") {
      evidence.set(input.ucpathId, { state: "uncertain", run });
    }
    for (const intent of intents) {
      const state = intentState(repositories, run, intent, input), prior = evidence.get(input.ucpathId);
      if (state !== undefined && (prior === undefined || STRENGTH[state] > STRENGTH[prior.state])) evidence.set(input.ucpathId, { state, run });
    }
  }
  return evidence;
}
