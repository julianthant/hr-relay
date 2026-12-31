import { z } from "zod";
import type { RunRecord } from "../../models/run/record.js";
import { ucpathWorkStudyIdempotencyKey, UcpathWorkStudyTransactionProofSchema } from "../../models/systems/ucpath/match-paypath-work-study.js";
import { UcpathSubmitPayPathWorkStudy } from "../../models/systems/ucpath/submit-paypath-work-study.js";
import { UcpathTransactionReceiptSchema } from "../../models/ui/ucpath-ss-smart-hr.js";
import { UcpathUsDateSchema } from "../../models/ui/ucpath-smart-hr-termination.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../models/validation/schema-bound-value.js";
import { WorkStudyCanonicalInput } from "../../models/workflows/work-study/input.js";
import { EidSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { workStudyTarget, workStudyUsDate } from "../../rules/work-study/plan.js";
import type { WorkStudyResult } from "../../models/workflows/work-study/result.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { finishedResult, requireLookupRun } from "./ucpath-check-evidence.js";

export const PayPathFilingTarget = z.strictObject({
  emplId: EidSchema,
  positionNumber: z.string().regex(/^\d{1,32}$/u),
  transactionNumber: UcpathTransactionReceiptSchema.optional(),
});

const observation = { source: z.literal("relay-paypath-filing"), liveVerification: z.literal("unknown") };

export const PayPathFilingResult = z.discriminatedUnion("state", [
  z.strictObject({ ...observation, state: z.literal("recorded-filing"), effectiveDate: UcpathUsDateSchema }),
  z.strictObject({ ...observation, state: z.literal("unknown"),
    reason: z.enum(["no-exact-recorded-filing", "transaction-number-unverified", "not-established"]) }),
]);

type Repositories = {
  runResults: Pick<AuthorityRepositories["runResults"], "get">;
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "findByPermanentKey" | "listByRun">;
};
type FilingWorkflow = Readonly<{
  id: string;
  version: number;
  result: Readonly<{ schema: z.ZodType<WorkStudyResult | { state: "omitted" }> }>;
}>;
type Target = z.output<typeof PayPathFilingTarget>;
const proofSchema = schemaBoundValueSchema(UcpathWorkStudyTransactionProofSchema,
  deriveSchemaHash(UcpathWorkStudyTransactionProofSchema, "output"));
const inputSchema = schemaBoundValueSchema(WorkStudyCanonicalInput, deriveSchemaHash(WorkStudyCanonicalInput, "output"));

function matchesRecordedCommit(repositories: Repositories, run: RunRecord, key: string, receipt: unknown) {
  const intent = repositories.writeIntents.findByPermanentKey("ucpath", key);
  const { envelope } = run;
  if (intent?.status !== "committed" || intent.resolution !== undefined || intent.system !== "ucpath"
    || intent.taskId !== UcpathSubmitPayPathWorkStudy.id || intent.idempotencyKey !== key
    || intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt
    || intent.workflowId !== envelope.workflow || intent.itemId !== envelope.itemId) return false;
  const proof = proofSchema.safeParse(intent.completionProof);
  return proof.success && canonicalJsonStringify(proof.data.value) === canonicalJsonStringify(receipt);
}

function matchesRequestedTarget(key: string, target: Target) {
  const parts = key.split("|");
  return parts.length === 4 && parts[0] === "ucpath:paypath-work-study"
    && parts[1] === target.emplId && parts[2] !== undefined && parts[3] === target.positionNumber;
}

function holdsCommittedWrite(repositories: Repositories, run: RunRecord, target: Target) {
  return repositories.writeIntents.listByRun(run.envelope.runId).some(intent =>
    intent.status === "committed" && intent.taskId === UcpathSubmitPayPathWorkStudy.id
    && intent.runId === run.envelope.runId && intent.runAttempt === run.envelope.attempt
    && matchesRequestedTarget(intent.idempotencyKey, target));
}

function unknownFiling(reason: "no-exact-recorded-filing" | "not-established") {
  return { source: "relay-paypath-filing", liveVerification: "unknown", state: "unknown", reason } as const;
}

export function readPayPathFiling(
  workflow: FilingWorkflow, repositories: Repositories, run: RunRecord, target: Target,
): z.output<typeof PayPathFilingResult> {
  requireLookupRun(run, workflow);
  const observed = { source: "relay-paypath-filing", liveVerification: "unknown" } as const;
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done") {
    return unknownFiling(holdsCommittedWrite(repositories, run, target) ? "not-established" : "no-exact-recorded-filing");
  }
  const { schemaHash, value } = run.input.parsed;
  const input = inputSchema.safeParse({ schemaHash, value });
  if (!input.success || input.data.value.emplId !== target.emplId) return unknownFiling("no-exact-recorded-filing");
  const result = finishedResult(repositories, run, workflow.result.schema);
  if (result.state !== "saved") return unknownFiling("no-exact-recorded-filing");
  const { plan, receipt } = result;
  if (plan.emplId !== target.emplId || plan.current.positionNumber !== target.positionNumber
    || receipt.emplId !== target.emplId || receipt.effectiveDate !== plan.effectiveDate
    || plan.effectiveDate !== workStudyUsDate(input.data.value.effectiveDate)) return unknownFiling("no-exact-recorded-filing");
  if (!matchesRecordedCommit(repositories, run, ucpathWorkStudyIdempotencyKey(workStudyTarget(plan)), receipt)) {
    return unknownFiling(holdsCommittedWrite(repositories, run, target) ? "not-established" : "no-exact-recorded-filing");
  }
  if (target.transactionNumber !== undefined) return { ...observed, state: "unknown", reason: "transaction-number-unverified" };
  return { ...observed, state: "recorded-filing", effectiveDate: plan.effectiveDate };
}
