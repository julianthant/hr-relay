import type { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import { refreshedRunSettlement } from "../../../../models/run/result.js";
import { RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { RunIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { type DelegationManifest, DelegationManifestSchema, DependencyRecordSchema } from "../../../../rules/workflow/dependencies.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import {
  assertDelegationReplacement, authenticateDelegationDependency, childTerminalSettlement, currentDelegationManifests, delegationEdgeForChild,
  lifecycleChildEdge, prepareDelegationRetry, readDelegationCancellation, readDelegationEvidence, readDelegationReadiness, readDelegationWait,
  readQueueParents, retainedDelegationManifests,
} from "../delegation-authority.js";
import { DelegationRetryRequestSchema, DelegationSettlementRequestSchema } from "../delegation-contracts.js";
import { admitDelegationRefresh, settleDelegationRefresh } from "../delegation-refresh.js";
import { canTransitionMemberDependency } from "../member-dependency-transitions.js";
import { AuthenticatedRunContinuation, continuationDelegationGroups } from "../run-continuation-delegation.js";
import type { AuthorityConnection } from "./connection.js";

type DelegationConnection = Pick<AuthorityConnection, "authority" | "authorityWrite" | "delegationSnapshotMemo" | "insertSimpleRecord" | "parseNativeRow"
  | "prepare" | "readDelegationGroup" | "readDelegationWaitState" | "readRecord" | "transactionMode" | "updateRunRow" | "withAuthorityTransaction">;
type DelegationRepositories = Pick<AuthorityRepositories, "delegationManifests" | "dependencies">;
type Dependency = z.infer<typeof DependencyRecordSchema>;
type RetryRequest = z.infer<typeof DelegationRetryRequestSchema>;
type SettlementRequest = z.infer<typeof DelegationSettlementRequestSchema>;
type RetryProof = ReturnType<typeof prepareDelegationRetry>;

function parentRun(connection: DelegationConnection, parentRunId: string): RunRecord {
  const parent = connection.authority().runs.get(parentRunId);
  if (parent === undefined) throw new Error("delegation-parent-unavailable");
  return parent;
}

function groups(connection: DelegationConnection, parentRunId: string, selection: "current" | "retained" = "current") {
  const parent = parentRun(connection, parentRunId);
  const own = (selection === "retained" ? retainedDelegationManifests : currentDelegationManifests)(connection.authority(), parentRunId)
    .map(manifest => ({ manifest, group: connection.readDelegationGroup(manifest) }));
  const keys = new Set(own.map(({ group }) => `${group.invocation.nodeId}/${group.invocation.edgeId}`));
  return [...own, ...continuationDelegationGroups(connection.authority(), parent.envelope)
    .filter(({ group }) => !keys.has(`${group.invocation.nodeId}/${group.invocation.edgeId}`))];
}

function members(connection: DelegationConnection, manifestId: string) {
  const manifest = connection.authority().delegationManifests.get(manifestId);
  if (manifest === undefined) throw new Error("delegation-manifest-unavailable");
  return connection.readDelegationGroup(manifest).children;
}

function reconcile(connection: DelegationConnection, parentRunId: string, now: string): void {
  connection.withAuthorityTransaction(() => {
    const repositories = connection.authority();
    for (const manifest of retainedDelegationManifests(repositories, parentRunId)) {
      for (const { child, dependency } of repositories.dependencies.members(manifest.manifestId)) {
        const terminal = childTerminalSettlement(child, repositories);
        if (terminal === undefined || !canTransitionMemberDependency(dependency.state, terminal.state)) continue;
        const settlement = refreshedRunSettlement(child, terminal.result);
        repositories.dependencies.settle({ commandId: lifecycleCommandId("delegation-settlement", {
          dependencyId: dependency.dependencyId, childRunId: child.envelope.runId, childAttempt: child.envelope.attempt, resultDigest: terminal.result.resultDigest, ...(settlement === undefined ? {} : { settlement }) }),
        dependencyId: dependency.dependencyId, expectedVersion: dependency.version, runId: child.envelope.runId,
        childAttempt: child.envelope.attempt, resultDigest: terminal.result.resultDigest, state: terminal.state, now, ...(settlement === undefined ? {} : { settlement }) });
      }
    }
    settleDelegationRefresh(repositories, parentRunId, now, run => { connection.updateRunRow(run); });
  });
}

/** Replaces one stored dependency only while it still holds `current`. */
function replaceDependency(connection: DelegationConnection, current: Dependency, record: Dependency): void {
  connection.authorityWrite("delegation_dependencies", () => {
    const changes = sqliteChanges(connection.prepare("UPDATE delegation_dependencies SET payload_json=? WHERE id=? AND payload_json=?")
      .run(canonicalJsonStringify(record), current.dependencyId, canonicalJsonStringify(current)).changes);
    if (changes !== 1) throw new Error("delegation-dependency-cas-conflict");
    return { result: undefined, changes };
  });
}

function retryCommandId(repositories: AuthorityRepositories, request: RetryRequest): string {
  if (request.continuationOwner !== undefined) {
    return lifecycleCommandId("continuation-child-retry", { ownerRunId: request.continuationOwner.runId, previousRunId: request.previousRunId });
  }
  const source = repositories.commands.get(request.sourceCommandId);
  if (source?.family !== "run" || source.type !== "retry" && source.type !== "recover-run") throw new Error("delegation-retry-source-unavailable");
  return lifecycleCommandId(source.type === "recover-run" ? "operator-recover-run" : "operator-retry", request.sourceCommandId);
}

function retryOwnerMismatch(request: RetryRequest, proof: RetryProof, previous: RunRecord, next: RunRecord): boolean {
  const dependency = proof.child.dependency;
  return request.commandId !== lifecycleCommandId("delegation-retry", { dependencyId: dependency.dependencyId, previousRunId: previous.envelope.runId })
    || request.expectedVersion !== dependency.version || request.parentVersion !== proof.parent.version || canonicalJsonStringify(request.scope ?? null) !== canonicalJsonStringify(proof.scope ?? null) || (request.scope === undefined) !== (next.envelope.continuation !== undefined)
    || request.invocationCommandId !== proof.group.invocation.commandId || request.manifestId !== proof.group.manifest.manifestId
    || request.dependencyId !== dependency.dependencyId;
}

function retryRunMismatch(request: RetryRequest, proof: RetryProof, previous: RunRecord, next: RunRecord): boolean {
  return request.originalRunId !== proof.child.original.envelope.runId
    || request.originalAttempt !== proof.child.original.envelope.attempt || request.previousAttempt !== previous.envelope.attempt
    || request.resultDigest !== proof.terminal.result.resultDigest || request.replacementAttempt !== next.envelope.attempt
    || request.planFingerprint !== proof.group.manifest.manifestFingerprint || canonicalJsonStringify(request.policy) !== canonicalJsonStringify(proof.child.dependency.policy)
    || next.envelope.retryOf !== previous.envelope.runId || next.lifecycle.state !== "queued" || next.version !== 1;
}

function activateRetry(connection: DelegationConnection, input: unknown, now: string, refreshAuthorization?: object): void {
  connection.withAuthorityTransaction(() => {
    const repositories = connection.authority();
    const request = DelegationRetryRequestSchema.parse(input);
    const previous = repositories.runs.get(request.previousRunId), next = repositories.runs.get(request.replacementRunId);
    if (previous === undefined || next === undefined) throw new Error("delegation-retry-run-unavailable");
    const commandId = retryCommandId(repositories, request);
    const proof = prepareDelegationRetry(repositories, previous, { sourceCommandId: request.sourceCommandId,
      commandId, refreshAuthorization, replacementRunId: request.replacementRunId,
      ...(request.continuationOwner === undefined ? {} : { continuationOwner: request.continuationOwner }) });
    const dependency = proof.child.dependency;
    assertDelegationReplacement(repositories, proof.child.original, previous, next);
    if (retryOwnerMismatch(request, proof, previous, next) || retryRunMismatch(request, proof, previous, next)) throw new Error("delegation-retry-binding-mismatch");
    const { settlement: _settlement, ...withoutSettlement } = dependency;
    replaceDependency(connection, dependency, DependencyRecordSchema.parse({ ...withoutSettlement, state: "active", version: dependency.version + 1, updatedAt: now }));
  });
}

/** The group member a settlement names, with the terminal evidence the request must match. */
function settledChild(repositories: AuthorityRepositories, request: SettlementRequest, current: Dependency) {
  const manifest = repositories.delegationManifests.get(current.manifestId);
  if (manifest === undefined) throw new Error("delegation-manifest-unavailable");
  const selected = repositories.dependencies.authenticateGroup(manifest).children.find(child => child.dependency.dependencyId === request.dependencyId);
  if (selected === undefined || selected.child.envelope.runId !== request.runId || selected.child.envelope.attempt !== request.childAttempt) throw new Error("delegation-settlement-child-mismatch");
  const terminal = childTerminalSettlement(selected.child, repositories);
  if (terminal === undefined || terminal.state !== request.state || terminal.result.resultDigest !== request.resultDigest
    || request.commandId !== lifecycleCommandId("delegation-settlement", { dependencyId: request.dependencyId,
      childRunId: request.runId, childAttempt: request.childAttempt, resultDigest: request.resultDigest, ...(request.settlement === undefined ? {} : { settlement: request.settlement }) })) throw new Error("delegation-settlement-evidence-mismatch");
  return { child: selected.child, terminal };
}

type SettlementReplay = Readonly<{ previous: NonNullable<ReturnType<AuthorityRepositories["lifecycleJournal"]["getCommand"]>>; fingerprint: string; current: Dependency }>;

function assertSettlementReplay(repositories: AuthorityRepositories, request: SettlementRequest, { previous, fingerprint, current }: SettlementReplay): void {
  const audit = repositories.lifecycleJournal.findAuditByCommand(request.commandId);
  if (!("kind" in previous) || previous.kind !== "run-lifecycle" || previous.operation !== "delegation-settlement"
    || previous.requestFingerprint !== fingerprint || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(previous)
    || current.version !== request.expectedVersion + 1 || current.state !== request.state) throw new Error("delegation-settlement-replay-divergent");
}

function journalSettlement(repositories: AuthorityRepositories, request: SettlementRequest, fingerprint: string, child: RunRecord): void {
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", operation: "delegation-settlement", commandId: request.commandId,
    request, requestFingerprint: fingerprint, fence: { kind: "version", expectedVersion: request.expectedVersion }, recordedAt: request.now });
  repositories.lifecycleJournal.insertCommand(command);
  repositories.lifecycleJournal.insertAudit({ kind: "run-lifecycle", auditId: request.commandId, request: command,
    result: { kind: "run", runId: child.envelope.runId, appliedVersion: child.version }, completedAt: request.now });
}

function settle(connection: DelegationConnection, input: unknown): Dependency {
  return connection.withAuthorityTransaction(() => {
    const repositories = connection.authority();
    const request = DelegationSettlementRequestSchema.parse(input), current = repositories.dependencies.get(request.dependencyId);
    if (current === undefined) throw new Error("delegation-dependency-unavailable");
    const { child, terminal } = settledChild(repositories, request, current);
    const fingerprint = sha256Hex(`hrauto:run-lifecycle-command:v1\0delegation-settlement\0${canonicalJsonStringify(request)}`);
    const previous = repositories.lifecycleJournal.getCommand(request.commandId);
    if (previous !== undefined) {
      assertSettlementReplay(repositories, request, { previous, fingerprint, current });
      return current;
    }
    if (current.version !== request.expectedVersion || !canTransitionMemberDependency(current.state, request.state)) throw new Error("delegation-dependency-cas-conflict");
    const expectedSettlement = refreshedRunSettlement(child, terminal.result);
    if (canonicalJsonStringify(request.settlement ?? null) !== canonicalJsonStringify(expectedSettlement ?? null)) throw new Error("delegation-settlement-version-mismatch");
    const record = DependencyRecordSchema.parse({ ...current, state: request.state, ...(request.settlement === undefined ? {} : { settlement: request.settlement }), version: current.version + 1, updatedAt: request.now });
    replaceDependency(connection, current, record);
    journalSettlement(repositories, request, fingerprint, child);
    return record;
  });
}

function insertDependency(connection: DelegationConnection, input: unknown) {
  const record = DependencyRecordSchema.parse(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("delegation_dependencies", () => {
    const existing = connection.readRecord("delegation_dependencies", record.dependencyId, DependencyRecordSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new Error(`dependency ${record.dependencyId} already exists with different content`);
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO delegation_dependencies (id, delegation_id, payload_json, created_at) VALUES (?, ?, ?, ?)
            `).run(record.dependencyId, record.manifestId, json, record.createdAt);
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}

function listDependenciesByParentRun(connection: DelegationConnection, parentRunId: string) {
  const rows = connection.prepare(`
            SELECT * FROM delegation_dependencies
            WHERE parent_run_id = ?
            ORDER BY created_at, id
          `).all(RunIdSchema.parse(parentRunId));
  return Object.freeze(rows.map((row) => connection.parseNativeRow("delegation_dependencies",row,DependencyRecordSchema)));
}

function insertManifest(connection: DelegationConnection, input: unknown) {
  const record = DelegationManifestSchema.parse(input);
  return connection.insertSimpleRecord("run_delegations", { key: record.manifestId, input: record, schema: DelegationManifestSchema, createdAt: record.createdAt });
}

function createDependencyRepository(connection: DelegationConnection): DelegationRepositories["dependencies"] {
  return Object.freeze({
    authenticateGroup: (manifest: DelegationManifest) => connection.readDelegationGroup(manifest),
    snapshotMemo: (repositories: AuthorityRepositories) =>
      repositories === connection.authority() && connection.transactionMode() === "read" ? connection.delegationSnapshotMemo() : undefined,
    parents: (envelopes: readonly RunRecord["envelope"][]) => readQueueParents(connection.authority(), envelopes),
    groups: (parentRunId: string, selection?: "current" | "retained") => groups(connection, parentRunId, selection),
    continuedEvidence: (parentRunId: string, nodeId: string, edgeId: string) =>
      AuthenticatedRunContinuation.authenticate(connection.authority(), parentRun(connection, parentRunId).envelope).delegation(nodeId, edgeId),
    waitState: (parentRunId: string) => connection.readDelegationWaitState(parentRunId),
    wait: (parentRunId: string, descriptor: AnyWorkflowDescriptor) => readDelegationWait(connection.authority(), parentRun(connection, parentRunId), descriptor),
    evidence: (parentRunId: string, nodeId: string) => readDelegationEvidence(connection.authority(), parentRunId, nodeId),
    lifecycleEdgeForChild: (parentRunId: string, childRunId: string) => lifecycleChildEdge(connection.authority(), parentRunId, childRunId),
    edgeForChild: (parentRunId: string, childRunId: string) => delegationEdgeForChild(connection.authority(), parentRunId, childRunId),
    cancellationOutcome: (runId: string) => readDelegationCancellation(connection.authority(), runId),
    childHistory: (dependencyId: string) => authenticateDelegationDependency(connection.authority(), dependencyId).history,
    members: (manifestId: string) => members(connection, manifestId),
    readiness: (parentRunId: string, intent: "join" | "cancel") => readDelegationReadiness(connection.authority(), parentRunId, intent),
    reconcile: (parentRunId: string, now: string) => { reconcile(connection, parentRunId, now); },
    refreshAfterRetry: (input: unknown, authorization: object, now: string) => connection.withAuthorityTransaction(() =>
      admitDelegationRefresh(connection.authority(), DelegationRetryRequestSchema.parse(input), authorization, now, run => { connection.updateRunRow(run); })),
    activateRetry: (input: unknown, now: string, refreshAuthorization?: object) => { activateRetry(connection, input, now, refreshAuthorization); },
    settle: (input: unknown) => settle(connection, input),
    insert: (input: unknown) => insertDependency(connection, input),
    get: (dependencyId: string) => connection.readRecord("delegation_dependencies", dependencyId, DependencyRecordSchema),
    listByParentRun: (parentRunId: string) => listDependenciesByParentRun(connection, parentRunId),
  });
}

export function createDelegationRepositories(connection: DelegationConnection): DelegationRepositories {
  return {
    dependencies: createDependencyRepository(connection),
    delegationManifests: Object.freeze({
      listByParentRun: (parentRunId: string) => Object.freeze(connection.prepare(`SELECT * FROM run_delegations WHERE parent_run_id=? ORDER BY created_at,id`)
        .all(RunIdSchema.parse(parentRunId)).map(row => connection.parseNativeRow("run_delegations", row, DelegationManifestSchema))),
      insert: (input: unknown) => insertManifest(connection, input),
      get: (manifestId: string) => connection.readRecord("run_delegations", manifestId, DelegationManifestSchema),
    }),
  };
}
