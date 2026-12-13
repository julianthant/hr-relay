import type { RunRecord } from "../../models/run/record.js";
import { SearchPersonOrgOutputSchema } from "../../models/systems/ucpath/search-person-org.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../models/validation/schema-bound-value.js";
import { UcpathCheckResult } from "../../models/workflows/ucpath-check/input.js";
import { UcpathCheckInput, UcpathCheckResultSchema } from "../../models/workflows/ucpath-check/read-job-row.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import type { CrossCheckResult } from "./separations-cross-check.js";

const resultSchemaHash = deriveSchemaHash(UcpathCheckResult, "output");
const searchProof = schemaBoundValueSchema(SearchPersonOrgOutputSchema, deriveSchemaHash(SearchPersonOrgOutputSchema, "output"));
const unavailable = () => new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
type UcpathCheckIdentity = Readonly<{ id: string; version: number }>;

function finishedResult(repositories: Pick<AuthorityRepositories, "runResults">, run: RunRecord) {
  const { envelope, completion } = run;
  const result = repositories.runResults.get(envelope.runId);
  if (result === undefined || completion?.kind !== "done" || completion.resultDigest !== result.resultDigest
    || result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId
    || result.resultSchemaHash !== resultSchemaHash || result.result.protectedBindings !== undefined) throw unavailable();
  const parsed = UcpathCheckResult.safeParse(result.result.value);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

export function readUcpathCheckResult(repositories: Pick<AuthorityRepositories, "runResults">, run: RunRecord, workflow: UcpathCheckIdentity) {
  const { envelope, lifecycle } = run;
  if (envelope.workflow !== workflow.id || envelope.dryRun || envelope.parent !== undefined || envelope.descriptorVersion !== workflow.version
    || hasProtectedSubject(run.input.parsed.protectedBindings)) throw unavailable();
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return null;
  return finishedResult(repositories, run);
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
