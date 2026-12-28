import type { RunRecord } from "../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalClaimNextRequestSchema, CanonicalTransitionRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { appliedLifecycleCommand, ownsClaim, type ParkCommand } from "./held-check-journal.js";

type Change = { runId: string; before: number; after: number };
type Stop = { commandId: string; rootRunId: string; completedAt: string; position: number; changes: Change[]; dependencyIds: readonly string[] };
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
  const audit = repositories.commandAudits.findByCommand(commandId);
  if (!source || audit?.result.state !== "applied" || audit.result.commandId !== commandId || !same(audit.request, source)) return undefined;
  const changes = audit.versionChanges.flatMap(({ target, before, after }) => target.family === "run" ? [{ runId: target.runId, before, after }] : []);
  const root = changes.at(-1), { expectedVersion } = source.target;
  if (!root || changes.length !== audit.versionChanges.length || !same(audit.result.affectedTargets, audit.versionChanges.map(({ target }) => target))
    || !same(root, { runId: rootRunId, before: expectedVersion, after: expectedVersion + 1 })) return undefined;
  const cancelId = stopCommandId({ commandId }, rootRunId);
  const position = repositories.lifecycleJournal.runRevisions(rootRunId).find(entry => entry.commandId === cancelId)?.position;
  if (position === undefined || position === null) return undefined;
  return { commandId, rootRunId, completedAt: audit.completedAt, position, changes, dependencyIds: audit.affectedDependencyIds };
}

function stateAtStop(repositories: AuthorityRepositories, stop: Stop, { envelope: { runId }, lifecycle }: RunRecord) {
  const revisions = repositories.lifecycleJournal.runRevisions(runId), cancelId = stopCommandId(stop, runId);
  let existed = false, changed = false;
  for (const { commandId, operation, state, position } of revisions) {
    if (position === null) return undefined;
    if (position < stop.position && commandId !== cancelId) existed = true;
    else if (operation !== "transition" || state !== null) changed = true;
  }
  if (!existed) return revisions.length > 0 && !revisions.some(({ commandId }) => commandId === cancelId) ? "absent" : undefined;
  return changed || lifecycle.state !== "terminal" ? "open" : "ended";
}

function followsCascade(repositories: AuthorityRepositories, stop: Stop, parentRunId: string, cascade: Cascade): boolean {
  return repositories.runs.listChildren(parentRunId).every(child => {
    const { runId } = child.envelope, state = stateAtStop(repositories, stop, child);
    if (state === undefined || cascade.visited.has(runId)) return false;
    if (state === "absent") return true;
    cascade.visited.add(runId);
    const edge = repositories.dependencies.lifecycleEdgeForChild(parentRunId, runId);
    if (!edge) return false;
    if (edge.policy.cascadeCancel !== "cascade") return true;
    cascade.dependencyIds.push(edge.dependencyId);
    if (state === "open") cascade.targets.push(runId);
    return followsCascade(repositories, stop, runId, cascade);
  });
}

function matchesCascade(repositories: AuthorityRepositories, stop: Stop) {
  const cascade: Cascade = { targets: [stop.rootRunId], dependencyIds: [], visited: new Set([stop.rootRunId]) };
  return followsCascade(repositories, stop, stop.rootRunId, cascade)
    && same(stop.changes.map(({ runId }) => runId), cascade.targets.reverse()) && same(stop.dependencyIds, cascade.dependencyIds);
}

function waitingRuns(repositories: AuthorityRepositories, run: RunRecord, rootRunId: string) {
  const waiting = new Set<string>();
  for (let current: RunRecord | undefined = run; current && !waiting.has(current.envelope.runId);) {
    const { runId, parent }: RunRecord["envelope"] = current.envelope;
    waiting.add(runId);
    if (runId === rootRunId) return waiting;
    current = parent && repositories.runs.get(parent.runId);
  }
  return undefined;
}

function claimBefore(repositories: AuthorityRepositories, runId: string, before: number) {
  const versions = repositories.lifecycleJournal.claimVersions(runId).filter(version => version <= before), version = versions.at(-1);
  const command = version === undefined ? undefined : repositories.lifecycleJournal.findRunRevision(runId, version);
  const request = CanonicalClaimNextRequestSchema.safeParse(command?.request);
  if (version === undefined || command?.operation !== "claim-next" || !request.success) return undefined;
  return { version, workerId: request.data.workerId, claimGeneration: versions.length };
}

function keepsClaim(repositories: AuthorityRepositories, runId: string, command: ParkCommand, claim: NonNullable<ReturnType<typeof claimBefore>>) {
  if (!ownsClaim(command, runId, claim) || !appliedLifecycleCommand(repositories, command.commandId, command)) return false;
  if (command.operation === "renew-claim") return true;
  const request = CanonicalWorkerTransitionRequestSchema.safeParse(command.request);
  if (command.operation !== "worker-transition" || !request.success) return false;
  const { lifecycle } = request.data;
  return (lifecycle.state === "validating" || lifecycle.state === "running") && lifecycle.workerId === claim.workerId;
}

function stoppedEarlier(repositories: AuthorityRepositories, stop: Stop, { runId, before }: Change): boolean {
  const run = repositories.runs.get(runId), claim = claimBefore(repositories, runId, before);
  if (!run || !claim) return false;
  for (let version = before; version > claim.version; version--) {
    const command = repositories.lifecycleJournal.findRunRevision(runId, version);
    if (command?.operation === "transition") return provedStop(repositories, run, { command, version, before: stop.position });
    if (!command || !keepsClaim(repositories, runId, command, claim)) return false;
  }
  return false;
}

function stoppedTarget(repositories: AuthorityRepositories, stop: Stop, change: Change, waiting: ReadonlySet<string>) {
  const { runId, before, after } = change, commandId = stopCommandId(stop, runId);
  if (after === before) return repositories.lifecycleJournal.getCommand(commandId) === undefined && stoppedEarlier(repositories, stop, change);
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
  const waiting = waitingRuns(repositories, run, stop.rootRunId);
  const change = stop.changes.find(entry => entry.runId === runId);
  return waiting !== undefined && change?.before === version - 1 && change.after === version
    && matchesCascade(repositories, stop) && stop.changes.every(entry => stoppedTarget(repositories, stop, entry, waiting));
}

export function authenticatedStop(repositories: AuthorityRepositories, run: RunRecord, command: ParkCommand, version: number): boolean {
  return provedStop(repositories, run, { command, version, before: Number.POSITIVE_INFINITY });
}
