import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { delegationChildInputFingerprint } from "../../../models/workflow/delegation.js";
import { valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { OcrResultSchema } from "../../../models/workflows/ocr/result.js";
import {
  PreManualOcrReviewCheckpointSchema,
  RetainedOcrReviewSeedSchema,
  RetainedOcrArtifactRosterSeedSchema,
  type OcrReviewSeed,
} from "../../../models/workflows/ocr/review-seed.js";
import { ReadOcrReviewSeed } from "../../../models/workflows/ocr/read-review-seed.js";
import { PersonLookupResultSchema } from "../../../models/workflows/person-lookup/result.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import { RetainedOcrPageAccountingSchema, RetainedOcrPageReadingSchema } from "../../../models/workflows/ocr/page-accounting.js";
import type { RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readDelegationInvocationEvidence, readDelegationScopeEvidence } from "../../storage/sqlite/delegation-authority.js";
import { readOcrReviewCheckpointSeed } from "../lifecycle/ocr-review-authority.js";
import { OcrReviewRefusedError, OcrReviewUnsupportedFormatError } from "../../processing/ocr/review-authority.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";

export type AuthenticatedGroup = ReturnType<AuthorityRepositories["dependencies"]["authenticateGroup"]>;
const compactReviewHash = deriveSchemaHash(ReadOcrReviewSeed.output, "output");
const preManualCompactReviewHash = deriveSchemaHash(PreManualOcrReviewCheckpointSchema, "output");
const preManualRetainedReview = RetainedOcrReviewSeedSchema.safeExtend({
  accounting: RetainedOcrPageAccountingSchema.options[0],
  pages: PreManualOcrReviewCheckpointSchema.shape.pages,
});
const artifactRosterReviewSchemas = [
  RetainedOcrArtifactRosterSeedSchema,
  preManualRetainedReview.safeExtend({ roster: RetainedOcrArtifactRosterSeedSchema.shape.roster }),
];
const fullReviewSchemas = new Map(
  [RetainedOcrReviewSeedSchema, preManualRetainedReview, ...artifactRosterReviewSchemas]
    .map(schema => [deriveSchemaHash(schema, "output"), schema] as const),
);
const artifactRosterResults = new Map(artifactRosterReviewSchemas.map(review => [
  deriveSchemaHash(review, "output"),
  OcrResultSchema.extend({ review, identities: OcrResultSchema.shape.identities.element.options[0].array() }),
] as const));

export function retainedField(value: unknown, field: string): unknown {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, field)) throw new OcrReviewRefusedError();
  return Reflect.get(value, field);
}

export function originalCheckpoint(repositories: AuthorityRepositories, group: AuthenticatedGroup, nodeId: string) {
  const scope = readDelegationScopeEvidence(repositories, group.parent, group.invocation.scopeEvidence);
  if (sha256Hex(canonicalJsonStringify(valueFreeProtectedData(scope))) !== group.invocation.approvalDigest) throw new OcrReviewRefusedError();
  const sources = scope.filter(source => source.nodeId === nodeId && "checkpoint" in source);
  const source = sources[0];
  if (sources.length !== 1 || source === undefined || !("checkpoint" in source) || source.checkpoint === undefined) throw new OcrReviewRefusedError();
  return { checkpoint: source.checkpoint, scope };
}

function lookupReviewSeed(repositories: AuthorityRepositories, owner: RunRecord, { checkpoint, scope }: ReturnType<typeof originalCheckpoint>) {
  const { schemaHash, value } = checkpoint.output;
  if (schemaHash === compactReviewHash || schemaHash === preManualCompactReviewHash) {
    if (schemaHash === preManualCompactReviewHash && !PreManualOcrReviewCheckpointSchema.safeParse(value).success) {
      throw new OcrReviewRefusedError();
    }
    const seed = readOcrReviewCheckpointSeed(repositories, owner, value);
    const pages = scope.filter(source => source.nodeId === "read-pages");
    const receipt = pages[0]?.delegation;
    if (pages.length !== 1 || receipt === undefined) throw new OcrReviewRefusedError();
    const evidence = readDelegationInvocationEvidence(repositories, receipt.invocationCommandId, new Set(), receipt);
    if (canonicalJsonStringify(delegationEvidenceOutput(evidence, RetainedOcrPageReadingSchema))
      !== canonicalJsonStringify(seed.accounting.outcomes)) throw new OcrReviewRefusedError();
    return seed;
  }
  const schema = fullReviewSchemas.get(schemaHash);
  if (schema === undefined) throw new OcrReviewUnsupportedFormatError();
  const full = schema.safeParse(value);
  if (!full.success || canonicalJsonStringify(full.data.roster) !== canonicalJsonStringify(retainedField(owner.input.parsed.value, "roster"))) {
    throw new OcrReviewRefusedError();
  }
  return full.data;
}

export function assertPublishedCheckpoint(repositories: AuthorityRepositories, owner: RunRecord, nodeId: string, checkpoint: RunCheckpointRecord) {
  const publication = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded",
    checkpointLookupKey(checkpoint)), owner.envelope.runId);
  const wrongCheckpoint = () => checkpoint.runId !== owner.envelope.runId || checkpoint.workflowId !== owner.envelope.workflow
    || checkpoint.itemId !== owner.envelope.itemId || checkpoint.nodeId !== nodeId || checkpoint.attempt !== owner.envelope.attempt
    || checkpoint.descriptorVersion !== owner.envelope.descriptorVersion || checkpoint.contractFingerprint !== owner.envelope.contractFingerprint;
  if (wrongCheckpoint() || publication?.payload.kind !== "checkpoint-recorded" || publication.workflow !== checkpoint.workflowId
    || publication.scope.kind !== "run" || publication.scope.runId !== owner.envelope.runId || publication.occurredAt !== checkpoint.writtenAt
    || publication.payload.runId !== owner.envelope.runId || publication.payload.workflow !== checkpoint.workflowId
    || publication.payload.attempt !== checkpoint.attempt || publication.payload.claimGeneration !== checkpoint.claimGeneration
    || canonicalJsonStringify(publication.payload.checkpoint) !== canonicalJsonStringify(timelineCheckpointReference(checkpoint))) throw new OcrReviewRefusedError();
}

function artifactRosterAssociations(repositories: AuthorityRepositories, owner: RunRecord, group: AuthenticatedGroup,
  { build, seed }: { build: RunCheckpointRecord; seed: OcrReviewSeed }) {
  const artifactRosterResult = artifactRosterResults.get(build.output.schemaHash);
  if (group.invocation.nodeId !== "lookup-identities" || artifactRosterResult === undefined
    || group.invocation.children.some(child => child.sourceRecordIds !== undefined)) throw new OcrReviewRefusedError();
  const results = repositories.runCheckpoints.listByAttempt(owner.envelope.workflow, owner.envelope.itemId, "read-result", owner.envelope.attempt)
    .filter(row => row.runId === owner.envelope.runId && row.claimGeneration >= build.claimGeneration);
  const [result] = results;
  if (results.length !== 1 || !result || result.output.schemaHash !== deriveSchemaHash(artifactRosterResult, "output")) throw new OcrReviewRefusedError();
  assertPublishedCheckpoint(repositories, owner, "read-result", result);
  const parsed = artifactRosterResult.safeParse(result.output.value);
  if (!parsed.success || canonicalJsonStringify(parsed.data.review) !== canonicalJsonStringify(seed)) throw new OcrReviewRefusedError();
  const identities = parsed.data.identities;
  const native = readDelegationInvocationEvidence(repositories, group.invocation.commandId);
  if (canonicalJsonStringify(identities.map(identity => identity.outcome)) !== canonicalJsonStringify(delegationEvidenceOutput(native, PersonLookupResultSchema))
    || identities.length !== group.children.length || identities.some((identity, index) =>
      canonicalJsonStringify(identity.input) !== canonicalJsonStringify(group.children[index].child.input.parsed.value))) throw new OcrReviewRefusedError();
  return identities;
}

export function readLookup(repositories: AuthorityRepositories, owner: RunRecord, group: AuthenticatedGroup,
  family: string) {
  const source = originalCheckpoint(repositories,group,"build-review");
  const { checkpoint } = source;
  const seed = lookupReviewSeed(repositories, owner, source);
  if (seed.sourceRunId !== undefined && seed.sourceRunId !== owner.envelope.runId) throw new OcrReviewRefusedError();
  if (group.invocation.target.workflowId !== family) throw new OcrReviewRefusedError();
  const recordIds = new Set(seed.records.map(record => record.recordId));
  const associations = group.invocation.children.some(child => child.sourceRecordIds === undefined)
    ? artifactRosterAssociations(repositories, owner, group, { build: checkpoint, seed }) : undefined;
  const requests = group.children.map((member, index) => {
    const ids = group.invocation.children[index]?.sourceRecordIds ?? associations?.[index]?.recordIds;
    const input = member.child.input.parsed.value;
    if (ids === undefined || ids.length === 0 || !ids.every(id => recordIds.delete(id))
      || delegationChildInputFingerprint(input) !== member.entry.canonicalInputFingerprint) throw new OcrReviewRefusedError();
    return { member, lookup: { recordIds: ids, input, outcome: { itemId: member.child.envelope.itemId, runId: member.child.envelope.runId } } };
  });
  return { checkpoint, seed, requests };
}
