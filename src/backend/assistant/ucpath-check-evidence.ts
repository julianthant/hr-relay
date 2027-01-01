import { z } from "zod";
import type { RunRecord } from "../../models/run/record.js";
import { UcpathSearchTransactions } from "../../models/systems/ucpath/search-transactions.js";
import { SearchPersonOrgOutputSchema } from "../../models/systems/ucpath/search-person-org.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../models/validation/schema-bound-value.js";
import { UcpathCheckResult } from "../../models/workflows/ucpath-check/input.js";
import { UcpathCheckInput, UcpathCheckResultSchema } from "../../models/workflows/ucpath-check/read-job-row.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import type { CrossCheckResult } from "./separations-cross-check.js";

const smartHrResult = UcpathSearchTransactions.output;
const [match, noMatch, filteredNoMatch, unknown] = smartHrResult.options;
export const AssistantSmartHrLookupResult = z.discriminatedUnion("state", [
  match.omit({ emplId: true }).extend({ rows: match.shape.rows.element.omit({ transactionId: true, action: true })
    .extend({ transactionLastFour: z.string().regex(/^\d{4}$/u) }).array().min(1).max(299) }),
  noMatch.omit({ emplId: true, rows: true }),
  filteredNoMatch.omit({ emplId: true, rows: true }),
  unknown.omit({ emplId: true }),
]);
const searchProof = schemaBoundValueSchema(SearchPersonOrgOutputSchema, deriveSchemaHash(SearchPersonOrgOutputSchema, "output"));
const unavailable = () => new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
type LookupResults = { runResults: Pick<AuthorityRepositories["runResults"], "get"> };
type UcpathCheckIdentity = Readonly<{ id: string; version: number }>;

export function finishedResult<Schema extends z.ZodType>(repositories: LookupResults, run: RunRecord, schema: Schema): z.output<Schema> {
  const { envelope, completion } = run;
  const result = repositories.runResults.get(envelope.runId);
  if (result === undefined || completion?.kind !== "done" || completion.resultDigest !== result.resultDigest
    || result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId
    || result.resultSchemaHash !== deriveSchemaHash(schema, "output") || result.result.protectedBindings !== undefined) throw unavailable();
  const parsed = schema.safeParse(result.result.value);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export function requireLookupRun(run: RunRecord, workflow: UcpathCheckIdentity) {
  const { envelope } = run;
  if (envelope.workflow !== workflow.id || envelope.dryRun || envelope.parent !== undefined || envelope.descriptorVersion !== workflow.version
    || hasProtectedSubject(run.input.parsed.protectedBindings)) throw unavailable();
}

export function readUcpathCheckResult(repositories: LookupResults, run: RunRecord, workflow: UcpathCheckIdentity) {
  requireLookupRun(run, workflow);
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done") return null;
  return finishedResult(repositories, run, UcpathCheckResult);
}

export function readSmartHrLookupResult(repositories: LookupResults, run: RunRecord, workflow: UcpathCheckIdentity) {
  requireLookupRun(run, workflow);
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done") return null;
  const { emplId, ...result } = finishedResult(repositories, run, smartHrResult);
  if (emplId !== UcpathSearchTransactions.input.safeParse(run.input.parsed.value).data?.emplId) throw unavailable();
  if (result.state === "matched") {
    return AssistantSmartHrLookupResult.parse({
      ...result, rows: result.rows.map(({ transactionId, submittedAt, startDate, approvalStatus }) =>
        ({ transactionLastFour: transactionId.slice(-4), submittedAt, startDate, approvalStatus })),
    });
  }
  if (result.state === "no-match" || result.state === "filtered-no-match") {
    const { source, state, observedAt, scannedRowCount, appliedFilters, excludedByFilter } = result;
    return AssistantSmartHrLookupResult.parse({ source, state, observedAt, scannedRowCount, appliedFilters, excludedByFilter });
  }
  return AssistantSmartHrLookupResult.parse(result);
}

function searchCandidate(repositories: Pick<AuthorityRepositories, "runCheckpoints">, run: RunRecord) {
  const { envelope, claimGeneration } = run;
  const search = repositories.runCheckpoints.get({ workflowId: envelope.workflow, itemId: envelope.itemId,
    nodeId: "search-person", attempt: envelope.attempt, claimGeneration, runId: envelope.runId });
  if (search?.runId !== envelope.runId || search.descriptorVersion !== envelope.descriptorVersion || search.contractFingerprint !== envelope.contractFingerprint)
    throw unavailable();
  const evidence = searchProof.safeParse(search.output);
  if (!evidence.success) throw unavailable();
  const { results, selection } = evidence.data.value;
  return { results, selection };
}

export function readCrossCheckResult(repositories: Pick<AuthorityRepositories, "runResults" | "runCheckpoints">,
  run: RunRecord, workflow: UcpathCheckIdentity): CrossCheckResult | null {
  const input = UcpathCheckInput.safeParse(run.input.parsed.value), settled = readUcpathCheckResult(repositories, run, workflow);
  if (!input.success) throw unavailable();
  if (settled === null) return null;
  const parsed = UcpathCheckResultSchema.safeParse(settled);
  if (!parsed.success) throw unavailable();
  const result = parsed.data;
  if (result.state !== "found") return result;
  const { results, selection } = searchCandidate(repositories, run);
  const [candidate] = results;
  if (results.length !== 1 || candidate === undefined || candidate.emplId !== input.data.emplId || selection.status !== "resolved"
    || selection.selected.emplId !== candidate.emplId || candidate.employeeStatus !== result.jobStatus
    || (candidate.terminationDate || "None") !== result.terminationDate) throw unavailable();
  return { state: "found", fields: { eid: candidate.emplId, name: candidate.name, date: result.terminationDate } };
}
