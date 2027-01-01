import { StartCommandRequestSchema, type CommandAuditRecord, type CommandRequest, type CommandResult } from "../../../rules/commands/commands.js";
import { delegationChildCreateCommandId, delegationDependencyId, delegationInvocationCommandId, lifecycleCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { StartCommandResultWireSchema, type StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import { delegationPlanFingerprint } from "../../../models/workflow/delegation.js";
import type { StartPlanRecord } from "../../../models/run/start-plan.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { DelegationInvocationRequestSchema, DelegationRetryRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { CanonicalCreateRunRequestSchema, CanonicalPauseRequestSchema, CanonicalRecoverRunRequestSchema, CanonicalTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";

type Start = Extract<CommandRequest, { family: "start" }>;
type Applied = Extract<CommandResult, { state: "applied" | "already-applied" }>;
type Version = Readonly<{ before: number; after: number }>;
type Receipts = ReturnType<AuthorityRepositories["lifecycleJournal"]["readRunReceipts"]>;
type Receipt = NonNullable<ReturnType<Receipts["get"]>>;
type Recovery = ReturnType<typeof CanonicalRecoverRunRequestSchema.parse>;
type Recovered = Readonly<{ owner: NonNullable<Recovery["continuationOwner"]>; result: RunReceipt; previousRunId: string }>;
type Retry = ReturnType<typeof DelegationRetryRequestSchema.parse>;
type Creation = ReturnType<typeof CreationBinding.parse>;
type RunReceipt = ReturnType<typeof nativeRunReceipt>["result"];
type StartProof = Readonly<{ plan: StartPlanRecord; changes: ReadonlyMap<string, Version>; receipts: Receipts }>;
const CreationBinding = CanonicalCreateRunRequestSchema.pick({ sessionId: true, parent: true, workflow: true, dryRun: true, matchKey: true, continuation: true }).strip();

const same = (left: unknown, right: unknown): boolean => canonicalJsonStringify(left) === canonicalJsonStringify(right);

function consumedPlan(repositories: AuthorityRepositories, request: Start, completedAt: string) {
  const { startPlanId, workflowId, expectedVersion } = request.target;
  const plan = repositories.startPlans.get(startPlanId);
  if (plan === undefined || !same(
    [plan.startPlanId, plan.workflowId, plan.version, plan.plannedBy, plan.consumedBy ?? null,
      plan.descriptorFingerprint, plan.configFingerprint, plan.ingressSchemaHash, plan.canonicalInputSchemaHash, plan.inputFingerprint],
    [startPlanId, workflowId, expectedVersion + 1, request.requestedBy, { commandId: request.commandId, consumedAt: completedAt },
      request.payload.descriptorFingerprint, request.payload.configFingerprint, request.payload.ingressSchemaHash,
      request.payload.canonicalInputSchemaHash, request.payload.inputFingerprint],
  )) throw new Error("start-command-result-plan-mismatch");
  return plan;
}

function runChanges(request: Start, applied: Applied, changes: CommandAuditRecord["versionChanges"]) {
  const targets = new Set(applied.affectedTargets.map(target => canonicalJsonStringify(target)));
  if (targets.size !== applied.affectedTargets.length || changes.length !== targets.size) throw new Error("start-command-result-target-mismatch");
  const members = new Map<string, Version>();
  const anchor = canonicalJsonStringify({ family: "start", ...request.target });
  const nextPlanVersion = request.target.expectedVersion + 1;
  for (const { target, before, after } of changes) {
    const identity = canonicalJsonStringify(target);
    if (!targets.delete(identity)) throw new Error("start-command-result-target-mismatch");
    if (target.family === "run") members.set(target.runId, { before, after });
    else if (identity !== anchor || before !== request.target.expectedVersion || after !== nextPlanVersion) {
      throw new Error("start-command-result-target-mismatch");
    }
  }
  if (members.size === changes.length) throw new Error("start-command-result-target-mismatch");
  return members;
}

function nativeRunReceipt(receipts: Receipts, id: string, operation: Receipt["request"]["operation"]) {
  const audit = receipts.get(id);
  if (audit?.request.operation !== operation || audit.result.kind !== "run") {
    throw new Error("start-command-result-lifecycle-receipt-mismatch");
  }
  return { command: audit.request, result: audit.result };
}

function assertStartSession(sessions: AuthorityRepositories["runSessions"], id: string, request: Start) {
  const session = sessions.get(id);
  if (session?.workflow !== request.target.workflowId || !same(session.origin, {
    kind: "start-plan", startPlanId: request.target.startPlanId, actorId: request.requestedBy,
  })) throw new Error("start-command-result-session-mismatch");
}

function confirmCreatedRun(created: Creation, result: RunReceipt, plan: StartPlanRecord, index: number) {
  const continuation = result.continuation ?? null;
  if (created.sessionId === undefined || created.parent !== undefined || result.terminal !== undefined
    || created.matchKey !== plan.planned[index]?.matchKey || created.workflow !== plan.workflowId || created.dryRun !== plan.dryRun
    || result.appliedVersion !== 1
    || !same([created.continuation ?? null, plan.rerun?.continuation ?? null], [continuation, continuation])) {
    throw new Error("start-command-result-created-run-mismatch");
  }
  return created.sessionId;
}

function createdRoots(sessions: AuthorityRepositories["runSessions"], request: Start, proof: StartProof, ids: readonly string[]) {
  const { plan, receipts } = proof, roots = new Map<string, RunReceipt>();
  let sessionId: string | undefined;
  for (const [index, id] of ids.entries()) {
    const { command, result } = nativeRunReceipt(receipts, id, "create");
    const createdSession = confirmCreatedRun(CreationBinding.parse(command.request), result, plan, index);
    if (roots.has(result.runId)) throw new Error("start-command-result-created-run-mismatch");
    if (sessionId !== undefined && createdSession !== sessionId) throw new Error("start-command-result-session-mismatch");
    sessionId = createdSession;
    roots.set(result.runId, result);
  }
  if (sessionId !== undefined) assertStartSession(sessions, sessionId, request);
  return roots;
}

function assertSupersession(proof: StartProof, id: string, runId: string, before: number) {
  const { command, result } = nativeRunReceipt(proof.receipts, id, "transition");
  const transition = CanonicalTransitionRequestSchema.parse(command.request);
  const terminal = "lifecycle" in transition && transition.lifecycle.state === "terminal" ? transition.lifecycle : undefined;
  const after = before + 1;
  if (terminal?.outcome !== "superseded" || result.terminal?.outcome !== "superseded" || terminal.endedAt !== result.terminal.endedAt
    || transition.runId !== runId || transition.expectedVersion !== before || result.runId !== runId || result.appliedVersion !== after
    || !same(proof.changes.get(runId) ?? null, { before, after })) throw new Error("start-command-result-supersession-mismatch");
}

function recoveredMembers(receipts: Receipts, commandId: string, roots: ReadonlyMap<string, RunReceipt>) {
  const parents = new Map<string, Recovered>();
  for (const [id, audit] of receipts) {
    if (audit.request.operation !== "recover") continue;
    const { command, result } = nativeRunReceipt(receipts, id, "recover");
    const recovery = CanonicalRecoverRunRequestSchema.parse(command.request), owner = recovery.continuationOwner;
    if (owner === undefined || recovery.sourceCommandId !== commandId || result.appliedVersion !== 1 || result.terminal !== undefined
      || id !== lifecycleCommandId("continuation-child-retry", { ownerRunId: owner.runId, previousRunId: recovery.runId })
      || parents.has(result.runId) || roots.has(result.runId)) throw new Error("start-command-result-continuation-mismatch");
    parents.set(result.runId, { owner, result, previousRunId: recovery.runId });
  }
  assertRootLineage(roots, parents);
  return parents;
}

function assertRootLineage(roots: ReadonlyMap<string, RunReceipt>, parents: ReadonlyMap<string, Recovered>) {
  const bound = new Set(roots.keys());
  for (const runId of parents.keys()) {
    let current = runId;
    const chain = new Set<string>();
    while (!bound.has(current)) {
      const parent = parents.get(current)?.owner.runId;
      if (parent === undefined || chain.has(current)) throw new Error("start-command-result-continuation-mismatch");
      chain.add(current);
      current = parent;
    }
    for (const ancestor of chain) bound.add(ancestor);
  }
}

function matchedRetries(receipts: Receipts, commandId: string, parents: ReadonlyMap<string, Recovered>) {
  const retries = new Map<string, Retry>(), dependencies = new Set<string>();
  for (const [id, audit] of receipts) {
    if (audit.request.operation !== "delegation-retry") continue;
    const { command, result } = nativeRunReceipt(receipts, id, "delegation-retry");
    const retry = DelegationRetryRequestSchema.parse(command.request), recovered = parents.get(result.runId);
    if (retry.scope !== undefined) throw new Error("start-command-result-retry-scope-mismatch");
    if (recovered === undefined || retry.sourceCommandId !== commandId || result.runId !== retry.replacementRunId
      || id !== lifecycleCommandId("delegation-retry", { dependencyId: retry.dependencyId, previousRunId: retry.previousRunId })
      || retry.previousRunId !== recovered.previousRunId || !same(retry.continuationOwner ?? null, recovered.owner)
      || !same(result, recovered.result) || retries.has(result.runId)) throw new Error("start-command-result-continuation-mismatch");
    if (dependencies.has(retry.dependencyId)) throw new Error("start-command-result-duplicate-dependency");
    dependencies.add(retry.dependencyId);
    retries.set(result.runId, retry);
  }
  if (retries.size !== parents.size) throw new Error("start-command-result-continuation-mismatch");
  return [...retries.values()];
}

function recordedInvocation(receipts: Receipts, id: string) {
  const { command, result } = nativeRunReceipt(receipts, id, "delegation-invocation");
  const invocation = DelegationInvocationRequestSchema.parse(command.request);
  if (invocation.commandId !== id || id !== delegationInvocationCommandId(invocation) || result.runId !== invocation.runId
    || invocation.planFingerprint !== delegationPlanFingerprint({ ...invocation, workflowId: invocation.target.workflowId })) {
    throw new Error("start-command-result-hold-mismatch");
  }
  const slots = new Map(invocation.children.map((_, index) => [delegationDependencyId(id, index), index] as const));
  return { invocation, slots };
}

function retrySlot({ invocation, slots }: ReturnType<typeof recordedInvocation>, retry: Retry, issuer: RunReceipt) {
  const index = slots.get(retry.dependencyId);
  if (invocation.manifestId !== retry.manifestId || invocation.planFingerprint !== retry.planFingerprint
    || !same(invocation.policy, retry.policy) || index === undefined || invocation.children[index]?.reuse !== undefined) {
    throw new Error("start-command-result-hold-mismatch");
  }
  if (!issuer.continuation?.sources.some(source => source.runId === invocation.runId && source.attempt === invocation.attempt)) {
    throw new Error("start-command-result-continuation-source-mismatch");
  }
  return { invocation, createId: delegationChildCreateCommandId(invocation.commandId, index), originalRunId: retry.originalRunId };
}

function assertRetryChildren(journal: AuthorityRepositories["lifecycleJournal"], children: readonly ReturnType<typeof retrySlot>[]) {
  const receipts = journal.readRunReceipts(children.map(child => child.createId));
  for (const { invocation, createId, originalRunId } of children) {
    const { command, result } = nativeRunReceipt(receipts, createId, "create");
    const created = CreationBinding.parse(command.request);
    if (result.runId !== originalRunId || result.appliedVersion !== 1 || result.terminal !== undefined
      || created.parent?.runId !== invocation.runId || created.parent.edgeId !== invocation.edgeId
      || created.workflow !== invocation.target.workflowId) {
      throw new Error("start-command-result-retry-child-mismatch");
    }
  }
}

function ownerHolds(journal: AuthorityRepositories["lifecycleJournal"], retries: readonly Retry[], issuers: ReadonlyMap<string, RunReceipt>) {
  if (retries.length === 0) return new Set<string>();
  const indexed = retries.map(retry => ({ retry, id: lifecycleCommandId("delegation-manual-pause", retry.commandId) }));
  const receipts = journal.readRunReceipts([...new Set(indexed.flatMap(({ id, retry }) => [retry.invocationCommandId, id]))]);
  const holds = new Map<string, string>();
  const invocations = new Map<string, ReturnType<typeof recordedInvocation>>();
  const children: ReturnType<typeof retrySlot>[] = [];
  for (const { id, retry } of indexed) {
    const owner = retry.continuationOwner;
    if (owner === undefined) throw new Error("start-command-result-hold-mismatch");
    const issuer = issuers.get(owner.runId);
    if (issuer?.appliedVersion !== owner.version) throw new Error("start-command-result-continuation-mismatch");
    const recorded = invocations.get(retry.invocationCommandId) ?? recordedInvocation(receipts, retry.invocationCommandId);
    invocations.set(retry.invocationCommandId, recorded);
    children.push(retrySlot(recorded, retry, issuer));
    const { invocation } = recorded;
    if (invocation.join !== "none" && invocation.policy.afterChildRetry === "manual-parent-resume") {
      holds.set(id, owner.runId);
    } else if (receipts.has(id)) throw new Error("start-command-result-hold-mismatch");
  }
  const advanced = holdVersions(receipts, holds);
  assertRetryChildren(journal, children);
  return advanced;
}

function holdVersions(receipts: Receipts, holds: ReadonlyMap<string, string>) {
  const advanced = new Set<string>(), acknowledged = new Set<string>();
  for (const [id, owner] of holds) {
    const { command, result } = nativeRunReceipt(receipts, id, "pause");
    const pause = CanonicalPauseRequestSchema.parse(command.request);
    if (pause.runId !== owner || result.runId !== pause.runId || result.terminal !== undefined || result.appliedVersion !== 2) {
      throw new Error("start-command-result-hold-mismatch");
    }
    if (pause.expectedVersion === 1 && !advanced.has(pause.runId)) advanced.add(pause.runId);
    else if (pause.expectedVersion === 2) acknowledged.add(pause.runId);
    else throw new Error("start-command-result-hold-mismatch");
  }
  for (const id of acknowledged) if (!advanced.has(id)) throw new Error("start-command-result-hold-mismatch");
  return advanced;
}

function assertCreatedVersions(proof: StartProof, roots: ReadonlyMap<string, RunReceipt>, parents: ReadonlyMap<string, Recovered>, advanced: ReadonlySet<string>) {
  for (const runId of [...roots.keys(), ...parents.keys()]) {
    const version = proof.changes.get(runId);
    if (version?.before !== 0 || version.after !== (advanced.has(runId) ? 2 : 1)) throw new Error("start-command-result-created-run-mismatch");
  }
}

function assertAppliedRuns(repositories: AuthorityRepositories, request: Start, plan: StartPlanRecord, changes: ReadonlyMap<string, Version>) {
  const { lifecycleJournal, runSessions } = repositories, { commandId } = request;
  const createIds = plan.planned.map((_, entry) => lifecycleCommandId("operator-create", { commandId, entry }));
  const supersessions = plan.planned.flatMap(item => item.supersedeTargets ?? []).map(({ runId, version }) => ({
    id: lifecycleCommandId("operator-supersede", { commandId, runId }), runId, version,
  }));
  const source = plan.rerun?.continuation === undefined ? undefined : commandId;
  const receipts = lifecycleJournal.readRunReceipts([...createIds, ...supersessions.map(entry => entry.id)], source);
  const proof = { plan, changes, receipts };
  const roots = createdRoots(runSessions, request, proof, createIds);
  for (const { id, runId, version } of supersessions) assertSupersession(proof, id, runId, version);
  const parents = recoveredMembers(receipts, commandId, roots);
  const issuers = new Map(roots);
  for (const [id, parent] of parents) issuers.set(id, parent.result);
  const advanced = ownerHolds(lifecycleJournal, matchedRetries(receipts, commandId, parents), issuers);
  assertCreatedVersions(proof, roots, parents, advanced);
  if (changes.size !== roots.size + supersessions.length + parents.size) throw new Error("start-command-result-target-mismatch");
}

function assertRecordedStart(repositories: AuthorityRepositories, request: Start, audit: CommandAuditRecord) {
  const result = audit.result;
  if (result.state !== "applied" && result.state !== "already-applied") return;
  const plan = consumedPlan(repositories, request, audit.completedAt);
  const changes = runChanges(request, result, audit.versionChanges);
  assertAppliedRuns(repositories, request, plan, changes);
}

export function createStartCommandResultQuery(database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot">, descriptors: { resolve(workflowId: string): unknown },
  heldStart: (commandId: string) => CommandRequest | undefined) {
  return (commandId: string): StartCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const stored = database.authority.commands.getWithSettlement(id);
      const request = StartCommandRequestSchema.safeParse(stored?.request ?? heldStart(id));
      if (!request.success || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      if (descriptors.resolve(request.data.target.workflowId) === undefined) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit !== undefined && !same(audit.request, request.data)) throw new Error("start-command-result-request-mismatch");
      if ((stored?.outcome ?? null) !== (audit === undefined ? null : canonicalJsonStringify(audit))) {
        throw new Error("start-command-result-settlement-mismatch");
      }
      if (audit === undefined) return { state: "pending" };
      assertRecordedStart(database.authority, request.data, audit);
      return StartCommandResultWireSchema.parse({ state: "recorded", request: request.data, result: audit.result });
    });
  };
}
