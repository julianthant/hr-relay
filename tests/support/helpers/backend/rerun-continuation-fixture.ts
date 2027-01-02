import { recordHistoricalRecover } from "./record-historical-recover.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { DependencyIdSchema, EidSchema } from "../../../../src/rules/identity/ids.js";
import { delegationPlanFingerprint } from "../../../../src/models/workflow/delegation.js";
import { sourceBoundReadContract, sourceBoundReadDescriptor } from "../../fixtures/source-bound-read-fixtures.js";
import { writeFixtureMemoDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import { WRITE_FIXTURE_EID, WRITE_FIXTURE_NODE_ID } from "../../fixtures/write-sequencer-contracts.js";
import type { sourceBoundHarness } from "../../fixtures/integration/source-bound-fixtures.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { CanonicalPauseRequestSchema, CanonicalRecoverRunRequestSchema } from "../../../../src/backend/storage/sqlite/run-store-contracts.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { DelegationInvocationRequestSchema, DelegationRetryRequestSchema, FinishedEmergencyContactFilingScopeSchema } from "../../../../src/backend/storage/sqlite/delegation-contracts.js";
import { continuationEvidenceDigest } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CommandAuditRecordSchema, RunLifecycleCommandAuditRecordSchema, type CommandAuditRecord } from "../../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";

export const ContinuationInput = z.strictObject({ eid: EidSchema, memo: z.string().optional() });
const prior = writeFixtureMemoDescriptor;
export const continuationMetadata = { id: prior.id, version: prior.version, contractFingerprint: prior.contractFingerprint,
  code: prior.code, label: prior.label, icon: prior.icon, category: prior.category, canonicalInput: defineCanonicalInput(ContinuationInput, ContinuationInput, [{ eid: WRITE_FIXTURE_EID }]),
  inputSubject: "eid", surface: prior.surface, enqueue: prior.enqueue, actions: prior.actions, surfaces: {}, details: [],
  identity: { matchKey: (input: z.output<typeof ContinuationInput>) => `eid:${input.eid}` }, presentation: { title: (input: z.output<typeof ContinuationInput>) => input.eid }, scenarios: ["write-fixture/happy"],
} as const;

export const staleRead = defineTaskContract({ id: sourceBoundReadContract.id, title: sourceBoundReadContract.title, effect: sourceBoundReadContract.effect,
  input: sourceBoundReadContract.input, output: sourceBoundReadContract.output, errorCodes: sourceBoundReadContract.errorCodes,
  subject: sourceBoundReadContract.subject, scenarios: sourceBoundReadContract.scenarios, freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" },
  provenance: sourceBoundReadContract.provenance, example: sourceBoundReadContract.example });

export const staleChildDescriptor = defineWorkflowDescriptor({ id: sourceBoundReadDescriptor.id, version: 1,
  contractFingerprint: sourceBoundReadDescriptor.contractFingerprint, code: "sr", label: "Source read", icon: "Search", category: "operations",
  canonicalInput: sourceBoundReadDescriptor.canonicalInput, inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active",
  actions: sourceBoundReadDescriptor.actions, surfaces: {}, details: [], identity: { matchKey: (input: z.output<typeof ContinuationInput>) => input.eid },
  presentation: { title: (input: z.output<typeof ContinuationInput>) => input.eid }, scenarios: ["source-read/happy"],
  flow: flow(ContinuationInput).step("read", staleRead, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: staleRead.output, dependsOn: ["read"], derive: ({ outputs }) => outputs.read }) });

type RecoveryFixture = Pick<Awaited<ReturnType<typeof sourceBoundHarness>>, "database" | "clock" | "lifecycle" | "descriptors"> & { failed: RunRecord };
type EffectsFixture = Pick<Awaited<ReturnType<typeof sourceBoundHarness>>, "database"> & { descriptor: AnyWorkflowDescriptor };

export function runOwnedTransactionEffects(h: EffectsFixture, { envelope }: Pick<RunRecord, "envelope">) {
  const { writeIntents, runCheckpoints } = h.database.authority;
  const nodes = descriptorRuntimeNodes(h.descriptor);
  return {
    intents: writeIntents.listByRun(envelope.runId),
    checkpoints: runCheckpoints.listByItem(envelope.workflow, envelope.itemId, envelope.runId)
      .filter(row => row.runId === envelope.runId && nodes.some(node => node.kind === "transaction" && node.id === row.nodeId)),
  };
}

export function operatorRecover(h: RecoveryFixture, run = h.failed, replay = false) {
  const command = { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "recover-run", target: { runId: run.envelope.runId, expectedVersion: run.version } };
  const result = recordHistoricalRecover(h, h.descriptors.resolve, command);
  if (replay) {
    const repeated = recordHistoricalRecover(h, h.descriptors.resolve, command); assert.ok(repeated.state === "already-applied");
    assert.ok(result.state === "applied"); assert.deepEqual(repeated.affectedTargets, result.affectedTargets);
  }
  assert.equal(result.state, "applied"); assert.ok(result.state === "applied");
  const target = result.affectedTargets[0]; assert.ok(target?.family === "run");
  const next = h.database.authority.runs.get(target.runId); assert.ok(next); return next;
}

type ReceiptWorld = Pick<Awaited<ReturnType<typeof sourceBoundHarness>>, "database" | "descriptors">;
type ReceiptAudit = CommandAuditRecord & { result: Extract<CommandAuditRecord["result"], { state: "applied" | "already-applied" }> };
type Journal = AuthorityDatabase["authority"]["lifecycleJournal"];
type ReceiptEdit = (journal: ReturnType<Journal["readRunReceipts"]>) => ReturnType<Journal["readRunReceipts"]>;

function recordedQuery({ database, descriptors }: ReceiptWorld, audit: CommandAuditRecord, edit?: ReceiptEdit) {
  const authority = database.authority;
  const runs = { ...authority.runs, get: () => assert.fail("Start receipt read consulted a current run") };
  const lifecycleJournal = edit === undefined ? authority.lifecycleJournal : { ...authority.lifecycleJournal,
    readRunReceipts: (ids: readonly string[], source?: string) => edit(authority.lifecycleJournal.readRunReceipts(ids, source)) };
  const commandAudits = { ...authority.commandAudits, findByCommand: () => audit };
  const commands = { ...authority.commands, getWithSettlement: () => ({ request: audit.request, outcome: canonicalJsonStringify(audit) }) };
  return createStartCommandResultQuery({ authority: { ...authority, commands, commandAudits, lifecycleJournal, runs },
    withAuthorityReadSnapshot: read => database.withAuthorityReadSnapshot(read) }, descriptors, () => undefined)(audit.request.commandId);
}

function omitMember(audit: ReceiptAudit, id: string) {
  const retain = (target: CommandAuditRecord["versionChanges"][number]["target"]) => target.family !== "run" || target.runId !== id;
  return CommandAuditRecordSchema.parse({ ...audit, result: { ...audit.result, affectedTargets: audit.result.affectedTargets.filter(retain) },
    versionChanges: audit.versionChanges.filter(change => retain(change.target)) });
}

function assertManualHold(world: ReceiptWorld, audit: ReceiptAudit, parentId: string) {
  const journal = world.database.authority.lifecycleJournal;
  const source = journal.readRunReceipts([], audit.request.commandId);
  const holds = [...source.values()].filter(row => row.request.operation === "delegation-retry")
    .map(row => lifecycleCommandId("delegation-manual-pause", row.request.commandId));
  assert.equal(holds.length, 2);
  const revisions = [...journal.readRunReceipts(holds).values()].map(row => CanonicalPauseRequestSchema.parse(row.request.request).expectedVersion);
  assert.deepEqual(revisions.sort(), [1, 2]);
  const earlier = CommandAuditRecordSchema.parse({ ...audit, versionChanges: audit.versionChanges.map(change =>
    change.target.family === "run" && change.target.runId === parentId ? { ...change, after: 1 } : change) });
  const holdIds = new Set<string>(holds);
  const withoutPause: ReceiptEdit = receipts => new Map([...receipts].filter(([id]) => !holdIds.has(id)));
  assert.throws(() => recordedQuery(world, earlier, withoutPause), /start-command-result-lifecycle-receipt-mismatch/u);
  assert.throws(() => recordedQuery(world, earlier, receipts => scopedStartRetries(world.database, withoutPause(receipts))),
    /start-command-result-retry-scope-mismatch/u);
  assert.throws(() => recordedQuery(world, earlier, receipts => unjoinedInvocations(withoutPause(receipts))),
    /start-command-result-hold-mismatch/u);
  const unjoined = unjoinedRetryWithForeignDependency(journal, source);
  assert.throws(() => recordedQuery(world, earlier, receipts => unjoined(withoutPause(receipts))),
    /start-command-result-hold-mismatch/u);
}

type LifecycleAudit = z.infer<typeof RunLifecycleCommandAuditRecordSchema>;

function withLifecycleRequest(audit: LifecycleAudit, id: string, request: LifecycleAudit["request"]["request"]) {
  const { operation } = audit.request;
  return RunLifecycleCommandAuditRecordSchema.parse({ ...audit, auditId: id, request: { ...audit.request, commandId: id, request,
    requestFingerprint: runLifecycleRequestFingerprint(operation, request) } });
}

function fixtureSettlement(database: AuthorityDatabase, runId: string) {
  const run = database.authority.runs.get(runId);
  assert.ok(run);
  const retained = database.authority.runResults.getSettlement(runId, run.version);
  assert.ok(retained);
  return { runId, version: run.version, resultDigest: retained.result.resultDigest };
}

function fixtureSave(database: AuthorityDatabase, childRunId: string) {
  const { runs, runCheckpoints, writeIntents, writeAttempts } = database.authority;
  const child = runs.get(childRunId);
  assert.ok(child?.envelope.parent);
  const owner = runs.get(child.envelope.parent.runId);
  assert.ok(owner);
  const { workflow, itemId, runId, attempt } = owner.envelope;
  const checkpoint = runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt).find(row => row.nodeId === WRITE_FIXTURE_NODE_ID);
  const [intent] = writeIntents.listByRun(runId);
  assert.ok(checkpoint && intent?.status === "committed");
  const completed = writeAttempts.get(intent.currentAttemptId);
  assert.ok(completed?.outcome.state === "committed");
  return { checkpoint: { runId, workflowId: workflow, itemId, nodeId: checkpoint.nodeId, attempt,
    claimGeneration: checkpoint.claimGeneration, digest: continuationEvidenceDigest(checkpoint) },
    intentId: intent.writeIntentId, attemptId: completed.writeAttemptId, bindingDigest: intent.bindingProofDigest };
}

function scopedStartRetries(database: AuthorityDatabase, receipts: ReturnType<Journal["readRunReceipts"]>) {
  const altered = new Map(receipts);
  for (const [id, audit] of receipts) {
    if (audit.request.operation !== "delegation-retry") continue;
    const retry = DelegationRetryRequestSchema.parse(audit.request.request);
    const source = fixtureSettlement(database, retry.previousRunId);
    assert.equal(source.resultDigest, retry.resultDigest);
    const scope = FinishedEmergencyContactFilingScopeSchema.parse({ kind: "finishedEmergencyContactFiling",
      root: source, member: source, originalFailure: fixtureSettlement(database, retry.originalRunId), source,
      save: fixtureSave(database, retry.previousRunId) });
    altered.set(id, withLifecycleRequest(audit, id, DelegationRetryRequestSchema.parse({ ...retry, scope })));
  }
  return altered;
}

function unjoinedInvocations(receipts: ReturnType<Journal["readRunReceipts"]>) {
  const altered = new Map(receipts);
  for (const [id, audit] of receipts) {
    if (audit.request.operation !== "delegation-invocation") continue;
    const invocation = DelegationInvocationRequestSchema.parse(audit.request.request);
    altered.set(id, withLifecycleRequest(audit, id, DelegationInvocationRequestSchema.parse({ ...invocation, join: "none" })));
  }
  return altered;
}

function unjoinedRetryWithForeignDependency(journal: Journal, source: ReturnType<Journal["readRunReceipts"]>): ReceiptEdit {
  const retryReceipt = [...source.values()].find(row => row.request.operation === "delegation-retry");
  assert.ok(retryReceipt);
  const retry = DelegationRetryRequestSchema.parse(retryReceipt.request.request);
  const invocationReceipt = journal.readRunReceipts([retry.invocationCommandId]).get(retry.invocationCommandId);
  assert.ok(invocationReceipt);
  const invocation = { ...DelegationInvocationRequestSchema.parse(invocationReceipt.request.request), join: "none" as const };
  const planFingerprint = delegationPlanFingerprint({ ...invocation, workflowId: invocation.target.workflowId });
  const dependencyId = DependencyIdSchema.parse(lifecycleCommandId("delegation-dependency", {
    invocationCommandId: invocation.commandId, index: invocation.children.length,
  }));
  const commandId = lifecycleCommandId("delegation-retry", { dependencyId, previousRunId: retry.previousRunId });
  return receipts => {
    const altered = new Map(receipts);
    for (const [id, row] of receipts) {
      if (id === invocation.commandId) {
        altered.set(id, withLifecycleRequest(row, id, DelegationInvocationRequestSchema.parse({ ...invocation, planFingerprint })));
      } else if (row.request.operation === "delegation-retry") {
        const member = DelegationRetryRequestSchema.parse(row.request.request);
        assert.equal(member.invocationCommandId, invocation.commandId);
        const request = id === retry.commandId ? { ...member, dependencyId, commandId } : member;
        altered.delete(id);
        altered.set(request.commandId, withLifecycleRequest(row, request.commandId, DelegationRetryRequestSchema.parse({ ...request, planFingerprint })));
      }
    }
    return altered;
  };
}

function substituteSibling({ database }: ReceiptWorld, sourceId: string, duplicate: boolean): ReceiptEdit {
  const source = database.authority.lifecycleJournal.readRunReceipts([], sourceId);
  const [first, second] = [...source.values()].filter(row => row.request.operation === "delegation-retry");
  assert.ok(first && second);
  const retry = DelegationRetryRequestSchema.parse(first.request.request);
  const other = DelegationRetryRequestSchema.parse(second.request.request);
  const manifest = database.authority.delegationManifests.get(retry.manifestId);
  const successful = manifest?.children.find(child => child.dependencyId !== retry.dependencyId && child.dependencyId !== other.dependencyId);
  assert.ok(successful && other.invocationCommandId === retry.invocationCommandId);
  assert.equal(database.authority.runs.get(successful.childRunId)?.completion?.kind, "done");
  const dependencyId = duplicate ? other.dependencyId : successful.dependencyId;
  const commandId = lifecycleCommandId("delegation-retry", { dependencyId, previousRunId: retry.previousRunId });
  const replacement = withLifecycleRequest(first, commandId, DelegationRetryRequestSchema.parse({ ...retry, dependencyId, commandId }));
  return receipts => receipts.has(retry.commandId)
    ? new Map([...receipts].filter(([id]) => id !== retry.commandId)).set(commandId, replacement) : receipts;
}

function alterOwnerVersion(receipts: ReturnType<Journal["readRunReceipts"]>) {
  const altered = new Map(receipts);
  for (const [id, audit] of receipts) {
    const { operation, request } = audit.request;
    if (operation !== "recover" && operation !== "delegation-retry") continue;
    const schema = operation === "recover" ? CanonicalRecoverRunRequestSchema : DelegationRetryRequestSchema;
    const parsed = schema.parse(request);
    assert.ok(parsed.continuationOwner);
    altered.set(id, withLifecycleRequest(audit, id, schema.parse({
      ...parsed, continuationOwner: { ...parsed.continuationOwner, version: 99 },
    })));
  }
  return altered;
}

function alterOwnerAttempt(receipts: ReturnType<Journal["readRunReceipts"]>) {
  const altered = new Map(receipts);
  for (const [id, audit] of receipts) {
    if (audit.request.operation !== "delegation-retry") continue;
    const retry = DelegationRetryRequestSchema.parse(audit.request.request);
    const owner = retry.continuationOwner;
    assert.ok(owner);
    altered.set(id, withLifecycleRequest(audit, id, { ...retry, continuationOwner: { ...owner, attempt: owner.attempt + 1 } }));
    break;
  }
  return altered;
}

function moveRecoveredMember(receipts: ReturnType<Journal["readRunReceipts"]>, delegated: readonly [RunRecord, RunRecord]) {
  const [parent, child] = delegated, next = new Map(receipts);
  const owner = { runId: parent.envelope.runId, attempt: parent.envelope.attempt, version: 1 };
  for (const [id, audit] of receipts) {
    if (audit.result.kind !== "run" || audit.result.runId !== child.envelope.runId) continue;
    if (audit.request.operation === "delegation-retry") {
      const retry = DelegationRetryRequestSchema.parse(audit.request.request);
      next.set(id, withLifecycleRequest(audit, id, { ...retry, continuationOwner: owner }));
    } else if (audit.request.operation === "recover") {
      const recovery = CanonicalRecoverRunRequestSchema.parse(audit.request.request);
      const moved = lifecycleCommandId("continuation-child-retry", { ownerRunId: owner.runId, previousRunId: recovery.runId });
      next.delete(id);
      next.set(moved, withLifecycleRequest(audit, moved, { ...recovery, commandId: moved, continuationOwner: owner }));
    }
  }
  return next;
}

export function assertRecordedDelegationReceipt(world: ReceiptWorld & { commandId: string; replacements: readonly RunRecord[]; expected: number }) {
  const { database, commandId, replacements, expected } = world, ids = new Set(replacements.map(run => run.envelope.runId));
  const audit = database.authority.commandAudits.findByCommand(commandId);
  assert.ok(audit?.result.state === "applied");
  const applied = { ...audit, result: audit.result };
  for (const child of replacements) {
    assert.equal(child.lifecycle.state, "queued");
    const id = child.envelope.runId;
    assert.ok(audit.result.affectedTargets.some(target => target.family === "run" && target.runId === id));
    assert.ok(audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === id
      && change.before === 0 && change.after === child.version));
    assert.throws(() => recordedQuery(world, omitMember(applied, id)), /start-command-result-/u);
  }
  const parent = audit.versionChanges.find(change => change.target.family === "run" && !ids.has(change.target.runId));
  assert.ok(parent?.target.family === "run" && parent.before === 0);
  assert.equal(parent.after, expected);
  assert.equal(database.authority.runs.get(parent.target.runId)?.version, expected);
  const result = { state: "recorded", request: applied.request, result: applied.result };
  assert.deepEqual(createStartCommandResultQuery(database, world.descriptors, () => undefined)(commandId), result);
  assert.deepEqual(recordedQuery(world, applied), result);
  assert.throws(() => recordedQuery(world, applied, alterOwnerAttempt), /start-command-result-continuation-mismatch/u);
  assert.throws(() => recordedQuery(world, applied, alterOwnerVersion), /start-command-result-continuation-mismatch/u);
  if (expected === 2) assertManualHold(world, applied, parent.target.runId);
  else {
    assert.throws(() => recordedQuery(world, applied, substituteSibling(world, commandId, false)), /start-command-result-retry-child-mismatch/u);
    assert.throws(() => recordedQuery(world, applied, substituteSibling(world, commandId, true)), /start-command-result-duplicate-dependency/u);
    const [first, second] = replacements;
    assert.ok(first && second);
    const nested: ReceiptEdit = receipts => moveRecoveredMember(receipts, [first, second]);
    assert.throws(() => recordedQuery(world, applied, nested), /start-command-result-continuation-source-mismatch/u);
    assert.throws(() => recordedQuery(world, omitMember(applied, second.envelope.runId), nested), /start-command-result-/u);
  }
}
