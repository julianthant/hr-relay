import type { RunRecord } from "../../models/run/record.js";
import { SearchPersonOrgOutputSchema } from "../../models/systems/ucpath/search-person-org.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../models/validation/schema-bound-value.js";
import { UcpathCheckInput, UcpathCheckResultSchema } from "../../models/workflows/ucpath-check/read-job-row.js";
import { ucpathCheckWorkflow } from "../../workflows/ucpath-check/workflow.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import type { CrossCheckResult } from "./separations-cross-check.js";

const resultSchemaHash = deriveSchemaHash(UcpathCheckResultSchema, "output");
const searchProof = schemaBoundValueSchema(SearchPersonOrgOutputSchema, deriveSchemaHash(SearchPersonOrgOutputSchema, "output"));
const unavailable = () => new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");

export function readUcpathCheckResult(repositories: Pick<AuthorityRepositories, "runResults">, run: RunRecord) {
  const { envelope, lifecycle, completion } = run;
  if (envelope.workflow !== ucpathCheckWorkflow.id || envelope.dryRun || envelope.parent !== undefined || envelope.descriptorVersion !== ucpathCheckWorkflow.version
    || hasProtectedSubject(run.input.parsed.protectedBindings)) throw unavailable();
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return null;
  const result = repositories.runResults.get(envelope.runId);
  if (result === undefined || completion?.kind !== "done" || completion.resultDigest !== result.resultDigest
    || result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId
    || result.resultSchemaHash !== resultSchemaHash || result.result.protectedBindings !== undefined) throw unavailable();
  const parsed = UcpathCheckResultSchema.safeParse(result.result.value);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export function readCrossCheckResult(repositories: Pick<AuthorityRepositories, "runResults" | "runCheckpoints">, run: RunRecord): CrossCheckResult | null {
  const result = readUcpathCheckResult(repositories, run);
  if (result?.state !== "found") return result;
  const { envelope, claimGeneration } = run;
  const search = repositories.runCheckpoints.get(envelope.workflow, envelope.itemId, "search-person", envelope.attempt, claimGeneration);
  if (search?.runId !== envelope.runId || search.descriptorVersion !== envelope.descriptorVersion || search.contractFingerprint !== envelope.contractFingerprint)
    throw unavailable();
  const evidence = searchProof.safeParse(search.output), input = UcpathCheckInput.safeParse(run.input.parsed.value);
  if (!evidence.success || !input.success) throw unavailable();
  const { results, selection } = evidence.data.value;
  const [candidate] = results;
  if (results.length !== 1 || candidate === undefined || candidate.emplId !== input.data.emplId || selection.status !== "resolved"
    || selection.selected.emplId !== candidate.emplId || candidate.employeeStatus !== result.jobStatus
    || (candidate.terminationDate || "None") !== result.terminationDate) throw unavailable();
  return { state: "found", fields: { eid: candidate.emplId, name: candidate.name, date: result.terminationDate } };
}
