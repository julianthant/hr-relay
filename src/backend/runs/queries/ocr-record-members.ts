import { DelegatedRecordBindingSchema, type DelegatedRecordBinding } from "../../../models/workflow/delegated-record.js";
import { OcrApprovalReferenceSchema, OcrResultSchema } from "../../../models/workflows/ocr/result.js";
import { OcrCanonicalInputSchema } from "../../../models/workflows/ocr/input.js";
import type { OcrReviewSeed } from "../../../models/workflows/ocr/review-seed.js";
import { DelegationRefreshRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { authenticateDelegationRefresh } from "../../storage/sqlite/delegation-refresh.js";
import { QueueRecordMembersSchema, UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMembers } from "../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { markedRunRead } from "../../storage/sqlite/authority-errors.js";
import { childTerminalSettlement } from "../../storage/sqlite/delegation-retry-lineage.js";
import { authenticateOcrOperator, ocrReviewDescriptor, readOcrReviewAuthority } from "../lifecycle/ocr-review-authority.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { WorkflowRecords } from "../../../workflow-kit/records-declaration.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { retainedField, readLookup, type AuthenticatedGroup } from "./ocr-record-source.js";
import { runLink, runStatus, readingMember, pageFailureMembers, recordRows } from "./ocr-record-rows.js";
import { approvedParentMembers, displayHostMembers } from "./ocr-approved-members.js";
import { dailyOcrFacts, type DailyOcrFacts } from "./ocr-record-facts.js";

type WorkflowResolver = (workflowId: string) => AnyWorkflowDescriptor | undefined;

function assertPublishedCheckpoint(repositories: AuthorityRepositories, owner: RunRecord, nodeId: string, checkpoint: RunCheckpointRecord) {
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

type Lookup = ReturnType<typeof readLookup>;
function retainedHistory(lookups: readonly Lookup[], recordId: DelegatedRecordBinding["record"]["recordId"], member: AuthenticatedGroup["children"][number]) {
  return [...new Set([...lookups.flatMap(entry => entry.requests.filter(previous => previous.lookup.recordIds.includes(recordId)
    && previous.member.history.includes(member.child.envelope.runId)).flatMap(previous => previous.member.history)), ...member.history])];
}

function sameRecord(seed: OcrReviewSeed, previous: OcrReviewSeed, id: string) {
  const currentRecord = seed.records.find(record => record.recordId === id);
  const source = previous.records.find(record => record.recordId === id);
  return currentRecord !== undefined && source !== undefined && canonicalJsonStringify(currentRecord) === canonicalJsonStringify(source);
}

function readOcrRecordSource(repositories: AuthorityRepositories, runId: string) {
  const owner = repositories.runs.get(runId);
  if (owner?.envelope.workflow !== "ocr") throw new OcrReviewRefusedError();
  const groups = repositories.dependencies.groups(runId);
  const currentIds = new Set(groups.map(({ manifest }) => manifest.manifestId));
  const retained = repositories.dependencies.groups(runId,"retained");
  const lookups = retained.filter(({ group }) => ["lookup-identities", "lookup-signers"].includes(group.invocation.nodeId)).map(({ group, manifest }) => {
    const family = group.invocation.nodeId === "lookup-identities" ? "person-lookup" : "i9-lookup";
    return { group, manifest, ...readLookup(repositories, owner, group, { family, assertPublishedCheckpoint }) };
  });
  const current = lookups.filter(({ manifest }) => currentIds.has(manifest.manifestId));
  if (current.length === 0) return undefined;
  if (new Set(current.map(({ group }) => group.invocation.nodeId)).size !== current.length) throw new OcrReviewRefusedError();
  const epoch = current.reduce((latest,entry) => entry.checkpoint.claimGeneration > latest.checkpoint.claimGeneration ? entry : latest);
  const seed = epoch.seed;
  if (current.some(entry => entry.checkpoint.claimGeneration === epoch.checkpoint.claimGeneration
    && canonicalJsonStringify(entry.seed) !== canonicalJsonStringify(seed))) throw new OcrReviewRefusedError();
  const selected = current.flatMap(entry => entry.requests.filter(({ lookup }) =>
    entry.checkpoint.claimGeneration === epoch.checkpoint.claimGeneration || lookup.recordIds.every(id => sameRecord(seed, entry.seed, id))));
  const bindings = selected.flatMap(({ lookup,member }) => lookup.recordIds.map(recordId => ({
    record: { runId: owner.envelope.runId,recordId }, currentChildRunId: member.child.envelope.runId,
    childRunIds: retainedHistory(lookups, recordId, member),
  })));
  const recordOrder = new Map(seed.records.map((record,index) => [record.recordId,index]));
  bindings.sort((left,right) => {
    const a = recordOrder.get(left.record.recordId), b = recordOrder.get(right.record.recordId);
    if (a === undefined || b === undefined) throw new OcrReviewRefusedError();
    return a-b;
  });
  return { seed,checkpoint: epoch.checkpoint,bindings: DelegatedRecordBindingSchema.array().parse(bindings),selected,lookups,groups,retained };
}

export function readOcrRecordBindings(repositories: AuthorityRepositories, runId: string): Readonly<{ seed: OcrReviewSeed; bindings: readonly DelegatedRecordBinding[] }> | undefined {
  const source = readOcrRecordSource(repositories,runId);
  return source === undefined ? undefined : { seed: source.seed,bindings: source.bindings };
}

function endedUnfinished(run: RunRecord): boolean {
  return run.lifecycle.state === "terminal" && ["cancelled", "discarded", "superseded"].includes(run.lifecycle.outcome);
}

export function offeredOcrReview(authority: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  run: RunRecord, resolve: WorkflowResolver): ReturnType<typeof readOcrReviewAuthority> {
  const repositories = displayMembers(authority, run);
  const ocr = run.envelope.workflow === "ocr" ? run : hostedOcrRun(repositories, run);
  return ocr === undefined || endedUnfinished(run) ? undefined : reviewForOcr(repositories, reader, ocr, resolve);
}

function reviewForOcr(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  ocr: RunRecord, resolve: WorkflowResolver): ReturnType<typeof readOcrReviewAuthority> {
  return endedUnfinished(ocr) || ocrReviewDescriptor(repositories, ocr, resolve) === undefined
    ? undefined : readOcrReviewAuthority(repositories, reader, ocr.envelope.runId);
}

export type RecordSource = NonNullable<ReturnType<typeof readOcrRecordSource>>;
type Review = ReturnType<typeof readOcrReviewAuthority>;

function currentReview(repositories: AuthorityRepositories, owner: RunRecord, source: RecordSource, reviewAuthority: Review) {
  const runId = owner.envelope.runId;
  let review = reviewAuthority;
  if (review !== undefined && canonicalJsonStringify(review.revision.seed.review) !== canonicalJsonStringify(source.seed)) {
    authenticateDelegationRefresh(repositories,owner);
    const command = owner.delegationRefresh === undefined ? undefined : repositories.lifecycleJournal.getCommand(owner.delegationRefresh.commandId);
    if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-refresh") throw new OcrReviewRefusedError();
    const refresh = DelegationRefreshRequestSchema.parse(command.request);
    const origin = repositories.ocrReviews.revision(runId,1)?.origin;
    if (refresh.phase !== "admit" || origin?.kind !== "checkpoint"
      || origin.checkpoint.claimGeneration > refresh.claimGeneration || source.checkpoint.claimGeneration <= refresh.claimGeneration
      || !source.lookups.some(entry => entry.checkpoint.claimGeneration <= refresh.claimGeneration
        && canonicalJsonStringify(entry.seed) === canonicalJsonStringify(review?.revision.seed.review))) throw new OcrReviewRefusedError();
    review = undefined;
  }
  return review;
}

function completedIdentities(repositories: AuthorityRepositories, source: RecordSource, review: Review) {
  return review === undefined ? source.selected.flatMap(({ lookup,member }) => {
    const terminal = childTerminalSettlement(member.child,repositories);
    return terminal?.state !== "satisfied" ? [] : [OcrResultSchema.shape.identities.element.parse({ ...lookup,
      outcome: { ...lookup.outcome,state: "done",output: terminal.result.result.value } })];
  }) : [];
}

function recordGroups(repositories: AuthorityRepositories, source: RecordSource | undefined, runId: string) {
  const groups = source?.groups ?? repositories.dependencies.groups(runId);
  const lookups = groups.filter(({ group }) => ["lookup-identities", "lookup-signers"].includes(group.invocation.nodeId));
  const lookupChildren = new Map(lookups.flatMap(({ group, manifest }) => group.children.map(member => [member.child.envelope.runId, {
    child: member.child, visibility: manifest.policy.visibility,
  }] as const)));
  const pageGroups = groups.filter(({ group }) => group.invocation.nodeId === "read-pages");
  const pages = pageGroups[0];
  if (pageGroups.length > 1) throw new OcrReviewRefusedError();
  const covered = (source?.retained ?? repositories.dependencies.groups(runId,"retained")).filter(({ group }) => ["read-pages", "lookup-identities", "lookup-signers"].includes(group.invocation.nodeId));
  const runIds = [...new Set(covered.flatMap(({ group }) => group.children.flatMap(member => member.history)))];
  return { lookupChildren, pages, runIds };
}

type PresentedOcr = { members: QueueRecordMembers; facts: DailyOcrFacts | undefined };
type PresentationOptions = { records?: WorkflowRecords; resolve: WorkflowResolver; applyLookupVisibility: boolean; includeFacts?: boolean };

function presentedFacts(includeFacts: boolean | undefined, args: Parameters<typeof dailyOcrFacts>[0]) {
  return includeFacts === true ? dailyOcrFacts(args) : undefined;
}

function publishedLookups(repositories: AuthorityRepositories, owner: RunRecord, source: RecordSource): ReadonlySet<string> {
  return new Set(source.lookups.flatMap(({ checkpoint, requests }) => {
    const producer = checkpoint.runId === owner.envelope.runId ? owner : repositories.runs.get(checkpoint.runId);
    if (producer === undefined) return [];
    const publication = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)), checkpoint.runId);
    if (publication === undefined) return [];
    assertPublishedCheckpoint(repositories, producer, "build-review", checkpoint);
    return requests.map(({ lookup }) => lookup.outcome.runId);
  }));
}

function readOcrRecordPresentation(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  runId: string, { resolve, applyLookupVisibility, includeFacts, records }: PresentationOptions): PresentedOcr | undefined {
  const existence = reader.read(runId);
  if (existence.state !== "present" || existence.disposition !== "live") throw new OcrReviewRefusedError();
  const owner = existence.run;
  if (owner.envelope.workflow !== "ocr" || ocrReviewDescriptor(repositories, owner, resolve) === undefined) return undefined;
  authenticateOcrOperator(repositories, reader, owner);
  const reviewAuthority = endedUnfinished(owner) ? undefined : readOcrReviewAuthority(repositories, reader, runId);
  const workflowLabel = (id: string) => resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL;
  const statusOf = (run: RunRecord) => runStatus(repositories, run);
  const link = (run: RunRecord) => runLink(repositories, run, workflowLabel, run.envelope.runId === owner.envelope.runId && reviewAuthority !== undefined);
  const source = readOcrRecordSource(repositories, runId);
  const { lookupChildren, pages, runIds } = recordGroups(repositories, source, runId);
  const failures = pageFailureMembers(repositories, owner, pages?.group, link);
  if (source === undefined) {
    if (pages === undefined) return undefined;
    const childRunIds = pages.group.children.filter(member => statusOf(member.child) !== "failed").flatMap(member => member.history);
    return { members: QueueRecordMembersSchema.parse({ runIds, members: [readingMember(repositories, owner, pages.group,
      { childRunIds, status: statusOf(owner), workflowLabel, reviewAvailable: reviewAuthority !== undefined }), ...failures] }),
      facts: presentedFacts(includeFacts, { repositories, owner, seed: undefined, review: undefined, completed: [] }) };
  }
  const review = currentReview(repositories, owner, source, reviewAuthority);
  const completed = completedIdentities(repositories, source, review);
  const facts = presentedFacts(includeFacts, { repositories, owner, seed: source.seed, review, completed, records,
    ...(includeFacts === true ? { publishedLookupRunIds: publishedLookups(repositories, owner, source) } : {}) });
  const members = recordRows({ repositories, owner, source, review, pages: pages?.group, lookupChildren, link, statusOf, applyLookupVisibility }, completed);
  return { members: QueueRecordMembersSchema.parse({ runIds, members: [...members, ...failures] }),
    facts };
}

export function readOcrQueueMembers(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  runId: string, resolve: WorkflowResolver): QueueRecordMembers | undefined {
  const run = repositories.runs.get(runId);
  if (run === undefined) throw new OcrReviewRefusedError();
  return readOcrRecordPresentation(displayMembers(repositories, run), reader, runId, { resolve, applyLookupVisibility: true })?.members;
}

export function hostedOcrRun(repositories: AuthorityRepositories, host: RunRecord): RunRecord | undefined {
  if (host.envelope.workflow === "ocr" || !repositories.runs.listChildren(host.envelope.runId).some(child => child.envelope.workflow === "ocr")) return undefined;
  const hosted = repositories.dependencies.groups(host.envelope.runId).filter(({ manifest }) => manifest.policy.visibility !== "inline")
    .flatMap(({ group }) => group.children.filter(member => member.child.envelope.workflow === "ocr"));
  return hosted.length === 1 ? hosted[0]?.child : undefined;
}

function ocrParentId(run: RunRecord) {
  return run.envelope.workflow === "ocr" ? run.envelope.parent?.runId : undefined;
}

export function displayMembers(repositories: AuthorityRepositories, run: RunRecord): AuthorityRepositories {
  const parentId = ocrParentId(run);
  return displayHostMembers(repositories, parentId === undefined ? run : repositories.runs.get(parentId));
}

export function ocrHostRun(repositories: AuthorityRepositories, ocr: RunRecord): RunRecord | undefined {
  const hostId = ocrParentId(ocr);
  const host = hostId === undefined ? undefined : repositories.runs.get(hostId);
  return host !== undefined && hostedOcrRun(displayMembers(repositories, host), host)?.envelope.runId === ocr.envelope.runId ? host : undefined;
}

type QueueInput = { repositories: AuthorityRepositories; reader: Pick<RunRecordService, "read">; includeFacts?: boolean; records?: WorkflowRecords };
type QueueContext = QueueInput & { resolve: WorkflowResolver; run: RunRecord; descriptor: AnyWorkflowDescriptor };

function hostedPresentation(input: QueueInput, run: RunRecord, children: readonly RunRecord[], resolve: WorkflowResolver) {
  const repositories = displayMembers(input.repositories, run);
  const descriptor = resolve(run.envelope.workflow);
  if (descriptor === undefined) return undefined;
  if (run.envelope.workflow === "ocr") {
    const presented = readOcrRecordPresentation(repositories, input.reader, run.envelope.runId,
      { resolve, applyLookupVisibility: true, includeFacts: input.includeFacts, records: input.records });
    return presented === undefined ? undefined : { presentation: presented.members,
      facts: presented.facts === undefined ? new Map<string, DailyOcrFacts>()
        : new Map<string, DailyOcrFacts>([[run.envelope.runId, presented.facts]]) };
  }
  if (!children.some(child => child.envelope.workflow === "ocr") && run.envelope.continuation === undefined) return undefined;
  const sources = repositories.dependencies.groups(run.envelope.runId)
    .filter(({ manifest }) => manifest.policy.visibility !== "inline")
    .flatMap(({ group }) => group.children.filter(member => member.child.envelope.workflow === "ocr")
      .flatMap(member => hostedMembers({ ...input, repositories, resolve, run, descriptor }, member)));
  if (sources.length === 0) return undefined;
  return {
    presentation: QueueRecordMembersSchema.parse({
      runIds: [...new Set(sources.flatMap(source => source.members.runIds))], members: sources.flatMap(source => source.members.members),
    }),
    facts: new Map<string, DailyOcrFacts>(sources.flatMap(source => source.facts === undefined ? [] : [[source.ocrRunId, source.facts] as const])),
  };
}

export function readQueueRecordMembers(input: QueueInput, run: RunRecord, children: readonly RunRecord[], resolve: WorkflowResolver): QueueRecordMembers | undefined {
  return hostedPresentation(input, run, children, resolve)?.presentation;
}

export function readQueueRecordPresentation(input: QueueInput, run: RunRecord, children: readonly RunRecord[], records: WorkflowRecords): {
  presentation: QueueRecordMembers; facts: ReadonlyMap<string, DailyOcrFacts>;
} | undefined {
  return hostedPresentation({ ...input, includeFacts: true, records }, run, children, records.resolve);
}

type HostedMember = AuthenticatedGroup["children"][number];

function memberApproval({ repositories, reader, resolve, run }: QueueContext, member: HostedMember) {
  const approval = member.terminal?.state === "satisfied" && member.terminal.kind === "ordinary"
    ? OcrApprovalReferenceSchema.nullable().parse(retainedField(member.terminal.result.result.value, "approvedSnapshot")) : null;
  if (approval !== null && approval.sourceRunId !== member.child.envelope.runId) throw new OcrReviewRefusedError();
  const reading = OcrCanonicalInputSchema.shape.approval.parse(retainedField(member.child.input.parsed.value, "approval")) === "release" && approval === null
    && (endedUnfinished(run) || reviewForOcr(repositories, reader, member.child, resolve) === undefined);
  return { approval, reading };
}

function hostedMembers(context: QueueContext, member: HostedMember) {
  const { repositories, reader, resolve, run, descriptor } = context;
  if (resolve(member.child.envelope.workflow) === undefined) return [];
  const named = context.includeFacts === true ? member.child.envelope : undefined;
  if (named !== undefined) authenticateOcrOperator(repositories, reader, run);
  const { approval, reading } = markedRunRead(named, () => memberApproval(context, member));
  if (reading) return markedRunRead(named, () => readingRows(context, member));
  const hasMembers = hasApprovedMembers(repositories, run, descriptor);
  const source = markedRunRead(named, () => readOcrRecordPresentation(repositories, reader, member.child.envelope.runId,
    { resolve, applyLookupVisibility: !hasMembers, includeFacts: context.includeFacts, records: context.records }));
  if (source === undefined) return [];
  const members = approval !== null && hasMembers
    ? approvedParentMembers({ repositories, reader, resolve, assertPublishedCheckpoint }, run, source.members, approval) : source.members;
  return [{ ocrRunId: member.child.envelope.runId, members, facts: source.facts }];
}

function hasApprovedMembers(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor) {
  return repositories.dependencies.groups(run.envelope.runId)
    .some(({ group }) => group.invocation.nodeId === "members" && group.invocation.edgeId === "approved-records")
    || descriptor.version === run.envelope.descriptorVersion && descriptor.contractFingerprint === run.envelope.contractFingerprint
      && descriptorRuntimeNodes(descriptor).some(node => node.kind === "child-run" && node.id === "members" && node.edgeId === "approved-records");
}

function readingRows({ repositories, reader, resolve, run, includeFacts }: QueueContext, member: HostedMember) {
  const workflowLabel = (id: string) => resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL;
  authenticateOcrOperator(repositories,reader,member.child);
  const groups = repositories.dependencies.groups(member.child.envelope.runId);
  const pages = groups.filter(({ group }) => group.invocation.nodeId === "read-pages");
  if (pages.length > 1) throw new OcrReviewRefusedError();
  if (pages[0] === undefined) return [];
  const runIds = [...new Set(groups.flatMap(({ group }) => group.children.flatMap(child => child.history)))];
  const failures = pageFailureMembers(repositories, member.child, pages[0].group, page => runLink(repositories, page, workflowLabel, false));
  const failed = new Set(failures.flatMap(failure => failure.childRunIds));
  const reading = failures.length < pages[0].group.children.length
    ? [readingMember(repositories, member.child, pages[0].group, { childRunIds: runIds.filter(id => !failed.has(id)),
      status: runStatus(repositories, run), workflowLabel, reviewAvailable: false })] : [];
  return [{ ocrRunId: member.child.envelope.runId, members: QueueRecordMembersSchema.parse({ runIds, members: [...reading, ...failures] }),
    facts: presentedFacts(includeFacts, { repositories, owner: member.child, seed: undefined, review: undefined, completed: [] }) }];
}
