import { commandAudit } from "../commands/command-replay.js";
import { terminalEvidenceResult } from "../../../models/run/result.js";
import type { RunRecord } from "../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalTransitionRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { appliedLifecycleCommand, matchesClaim, ownsClaim, type ParkCommand } from "./held-check-journal.js";

type Change = { runId: string; before: number; after: number };
type Revision = ReturnType<AuthorityRepositories["lifecycleJournal"]["runRevisions"]>[number];
type Stop = { first: number; commandId: string; rootRunId: string; completedAt: string; position: number;
  changes: Change[]; dependencyIds: readonly string[] };
type Cascade = { targets: string[]; dependencyIds: string[]; visited: Set<string> };
type Cancellation = { command: ParkCommand; version: number; before: number };

function same(left: unknown, right: unknown) {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

function stopCommandId({ commandId }: Pick<Stop, "commandId">, runId: string) {
  return lifecycleCommandId("operator-cancel", { commandId, runId });
}

function cancellationSource(command: ParkCommand) {
  const parsed = CanonicalTransitionRequestSchema.safeParse(command.request);
  return parsed.success && "cancellationSource" in parsed.data ? parsed.data.cancellationSource : undefined;
}

function operatorStop(repositories: AuthorityRepositories, commandId: string, rootRunId: string) {
  const source = repositories.commands.get(commandId);
  return source?.family === "run" && source.type === "cancel" && source.commandId === commandId && source.source === "dashboard"
    && source.requestedBy === LOCAL_OPERATOR_ACTOR_ID && source.target.runId === rootRunId ? source : undefined;
}

function auditedStop(repositories: AuthorityRepositories, commandId: string, rootRunId: string): Stop | undefined {
  const source = operatorStop(repositories, commandId, rootRunId);
  const audit = source && commandAudit(repositories, source);
  if (!source || audit?.result.state !== "applied" || audit.result.commandId !== commandId || !same(audit.request, source)) return undefined;
  const changes = audit.versionChanges.flatMap(({ target, before, after }) => target.family === "run" ? [{ runId: target.runId, before, after }] : []);
  const root = changes.at(-1), { expectedVersion } = source.target;
  if (!root || changes.length !== audit.versionChanges.length || !same(audit.result.affectedTargets, audit.versionChanges.map(({ target }) => target))
    || !same(root, { runId: rootRunId, before: expectedVersion, after: expectedVersion + 1 })) return undefined;
  const order = cancellationOrder(repositories, commandId, changes);
  return order && { commandId, rootRunId, completedAt: audit.completedAt, ...order, changes, dependencyIds: audit.affectedDependencyIds };
}

function cancellationOrder(repositories: AuthorityRepositories, commandId: string, changes: Change[]) {
  let first = 0, position = 0;
  for (const { runId, before, after } of changes) {
    if (before === after) continue;
    const id = stopCommandId({ commandId }, runId);
    const rows = repositories.lifecycleJournal.runRevisions(runId).filter(row => row.commandId === id);
    const row = rows[0];
    if (rows.length !== 1 || !row?.position || row.position <= position || row.version !== after || row.operation !== "transition") return undefined;
    position = row.position;
    if (!first) first = position;
  }
  return { first, position };
}

function orderedHistory(repositories: AuthorityRepositories, run: RunRecord) {
  const { runId } = run.envelope;
  const rows = repositories.lifecycleJournal.runRevisions(runId).toSorted((a, b) => (a.position ?? 0) - (b.position ?? 0));
  let version = 0, position = 0;
  for (const row of rows) {
    if (row.position === null || row.position <= position || row.version < version || row.version > version + 1) return undefined;
    position = row.position;
    version = row.version;
  }
  return version === run.version ? rows : undefined;
}

function provedOrigin(repositories: AuthorityRepositories, runId: string, row: Revision) {
  const origin = repositories.lifecycleJournal.findRunOrigin(runId);
  if (!origin || row.version !== 1 || origin.commandId !== row.commandId || origin.operation !== row.operation) return false;
  const entry = appliedLifecycleCommand(repositories, row.commandId, origin);
  return entry?.applied.runId === runId && entry.applied.appliedVersion === 1 && entry.applied.terminal === undefined;
}

function appliedRevision(repositories: AuthorityRepositories, runId: string, row: Revision) {
  const command = repositories.lifecycleJournal.getCommand(row.commandId);
  if (!command || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== row.operation) return undefined;
  const entry = appliedLifecycleCommand(repositories, row.commandId, command);
  return entry?.applied.runId === runId && entry.applied.appliedVersion === row.version ? entry : undefined;
}

function endingRevision(repositories: AuthorityRepositories, runId: string, rows: Revision[]) {
  for (const row of rows.toReversed()) {
    if (row.operation !== "transition" || row.state !== null) return row;
    const entry = appliedRevision(repositories, runId, row);
    const request = CanonicalTransitionRequestSchema.safeParse(entry?.command.request);
    if (!request.success || !("displayName" in request.data) || request.data.runId !== runId
      || request.data.commandId !== row.commandId || request.data.expectedVersion !== row.version - 1) return undefined;
  }
  return undefined;
}

function provedEnding(repositories: AuthorityRepositories, stop: Stop, runId: string, rows: Revision[]) {
  const row = endingRevision(repositories, runId, rows);
  if (!row) return false;
  const settlement = repositories.runResults.getSettlement(runId, row.version);
  if (!settlement || settlement.run.envelope.runId !== runId || settlement.run.version !== row.version) return false;
  const { lifecycle, completion } = settlement.run;
  const entry = appliedRevision(repositories, runId, row);
  if (!entry || lifecycle.state !== "terminal") return false;
  const { command } = entry;
  if (cancellationSource(command)?.commandId === stop.commandId) return false;
  if (completion) return (command.operation === "terminalize" || command.operation === "recover-crash")
    && same(command.fence, { kind: "terminal", expectedVersion: row.version - 1, ...completion.claim });
  return matchesSettlement(settlement.result, entry, lifecycle);
}

function matchesSettlement(result: Parameters<typeof terminalEvidenceResult>[0], { command, applied }: NonNullable<ReturnType<typeof appliedRevision>>,
  lifecycle: Extract<RunRecord["lifecycle"], { state: "terminal" }>) {
  const evidence = terminalEvidenceResult(result);
  return evidence?.kind === "lifecycle-evidence" && evidence.commandId === command.commandId
    && evidence.requestFingerprint === command.requestFingerprint && evidence.appliedVersion === applied.appliedVersion
    && same(applied.terminal ?? null, { outcome: lifecycle.outcome, endedAt: lifecycle.endedAt });
}

function stateAtStop(repositories: AuthorityRepositories, stop: Stop, run: RunRecord): "open" | "absent" | Revision[] | undefined {
  const { runId } = run.envelope;
  const change = stop.changes.find(target => target.runId === runId);
  if (change && change.after !== change.before) return "open";
  const rows = orderedHistory(repositories, run), origin = rows?.[0];
  if (!rows || !origin?.position || !provedOrigin(repositories, runId, origin)) return undefined;
  if (rows.some(row => row.position !== null && row.position >= stop.first && row.position <= stop.position)) return undefined;
  if (origin.position > stop.position) return "absent";
  const prior = rows.filter(row => row.position !== null && row.position < stop.first);
  if (change) return prior.at(-1)?.version === change.before && stoppedEarlier(repositories, stop, run, prior) ? "open" : undefined;
  return prior;
}

function followsCascade(repositories: AuthorityRepositories, stop: Stop, parentRunId: string, cascade: Cascade): boolean {
  return repositories.runs.listChildren(parentRunId).every(child => {
    const { runId } = child.envelope;
    if (cascade.visited.has(runId)) return false;
    cascade.visited.add(runId);
    const state = stateAtStop(repositories, stop, child);
    if (state === undefined) return false;
    if (state === "absent") return true;
    const edge = repositories.dependencies.lifecycleEdgeForChild(parentRunId, runId);
    if (!edge) return false;
    if (edge.policy.cascadeCancel !== "cascade") return true;
    cascade.dependencyIds.push(edge.dependencyId);
    if (state === "open") cascade.targets.push(runId);
    else if (!provedEnding(repositories, stop, runId, state)) return false;
    return followsCascade(repositories, stop, runId, cascade);
  });
}

function matchesCascade(repositories: AuthorityRepositories, stop: Stop) {
  const cascade: Cascade = { targets: [stop.rootRunId], dependencyIds: [], visited: new Set([stop.rootRunId]) };
  return followsCascade(repositories, stop, stop.rootRunId, cascade)
    && same(stop.changes.map(({ runId }) => runId), cascade.targets.reverse()) && same(stop.dependencyIds, cascade.dependencyIds);
}

function ancestry(repositories: AuthorityRepositories, run: RunRecord, rootRunId?: string) {
  const waiting = new Set<string>();
  for (let current: RunRecord | undefined = run; current && !waiting.has(current.envelope.runId);) {
    const { runId, parent, workflow }: RunRecord["envelope"] = current.envelope;
    waiting.add(runId);
    if (rootRunId === undefined ? !parent : runId === rootRunId) return { waiting, workflow };
    current = parent && repositories.runs.get(parent.runId);
  }
  return undefined;
}

function claimBefore(repositories: AuthorityRepositories, run: RunRecord, prior: Revision[]) {
  const { runId } = run.envelope;
  const claims = prior.filter(row => row.operation === "claim-next");
  const versions = repositories.lifecycleJournal.claimVersions(runId);
  const facts = repositories.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed");
  if (versions.length !== run.claimGeneration || facts.length !== versions.length) return undefined;
  const home = ancestry(repositories, run)?.workflow;
  for (const [index, row] of claims.entries()) {
    const owner = repositories.lifecycleJournal.findRunRevision(runId, row.version);
    const entry = owner && appliedLifecycleCommand(repositories, row.commandId, owner), fact = facts[index];
    if (!fact || !entry || versions[index] !== row.version || entry.applied.appliedVersion !== row.version
      || !matchesClaim(run, fact, entry, workflow => workflow === home)) return undefined;
  }
  const latest = claims.at(-1), fact = facts[claims.length - 1]?.fact;
  return latest && fact?.kind === "claimed" ? { version: latest.version, workerId: fact.workerId, claimGeneration: claims.length, claimedAt: fact.at } : undefined;
}

function keepsClaim(command: ParkCommand, runId: string, claim: { workerId: string; claimGeneration: number; claimedAt: string }) {
  if (!ownsClaim(command, runId, claim)) return false;
  if (command.operation === "renew-claim") return true;
  const request = CanonicalWorkerTransitionRequestSchema.safeParse(command.request);
  if (command.operation !== "worker-transition" || !request.success) return false;
  const { lifecycle } = request.data;
  return (lifecycle.state === "validating" || lifecycle.state === "running") && lifecycle.workerId === claim.workerId && lifecycle.claimedAt === claim.claimedAt;
}

function stoppedEarlier(repositories: AuthorityRepositories, stop: Stop, run: RunRecord, prior: Revision[]): boolean {
  const { runId } = run.envelope, claim = claimBefore(repositories, run, prior);
  if (!claim) return false;
  for (const row of prior.toReversed()) {
    if (row.version <= claim.version) return false;
    const command = repositories.lifecycleJournal.findRunRevision(runId, row.version);
    if (!command || command.commandId !== row.commandId || command.operation !== row.operation) return false;
    if (command.operation === "transition") return provedStop(repositories, run, { command, version: row.version, before: stop.first });
    const entry = appliedLifecycleCommand(repositories, row.commandId, command);
    if (!entry || entry.applied.runId !== runId || entry.applied.appliedVersion !== row.version
      || entry.applied.terminal !== undefined || !keepsClaim(command, runId, claim)) return false;
  }
  return false;
}

function stoppedTarget(repositories: AuthorityRepositories, stop: Stop, change: Change, waiting: ReadonlySet<string>) {
  const { runId, before, after } = change, commandId = stopCommandId(stop, runId);
  if (after === before) return repositories.lifecycleJournal.getCommand(commandId) === undefined;
  const entry = appliedLifecycleCommand(repositories, commandId);
  if (!entry || after !== before + 1 || entry.applied.runId !== runId || entry.applied.appliedVersion !== after) return false;
  const { command, applied: { terminal } } = entry, endedAt = stop.completedAt;
  const request = { commandId, runId, expectedVersion: before, lifecycle: { state: "terminal", outcome: "cancelled", endedAt },
    cancellationSource: { commandId: stop.commandId, rootRunId: stop.rootRunId } };
  return command.operation === "transition" && command.fence.kind === "version" && command.fence.expectedVersion === before
    && same(command.request, request)
    && (terminal === undefined || !waiting.has(runId) && same(terminal, { outcome: "cancelled", endedAt }));
}

function provedStop(repositories: AuthorityRepositories, run: RunRecord, { command, version, before }: Cancellation): boolean {
  const { runId } = run.envelope, source = cancellationSource(command);
  const stop = source && auditedStop(repositories, source.commandId, source.rootRunId);
  if (!stop || stop.position >= before || command.commandId !== stopCommandId(stop, runId)) return false;
  const waiting = ancestry(repositories, run, stop.rootRunId)?.waiting;
  const change = stop.changes.find(entry => entry.runId === runId);
  return waiting !== undefined && change?.before === version - 1 && change.after === version
    && matchesCascade(repositories, stop) && stop.changes.every(entry => stoppedTarget(repositories, stop, entry, waiting));
}

export function authenticatedStop(repositories: AuthorityRepositories, run: RunRecord, command: ParkCommand, version: number): boolean {
  return provedStop(repositories, run, { command, version, before: Number.POSITIVE_INFINITY });
}
