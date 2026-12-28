import type { RunRecord } from "../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { appliedLifecycleCommand, type ParkCommand } from "./held-check-journal.js";

type Change = { runId: string; before: number; after: number };
type Stop = { commandId: string; rootRunId: string; completedAt: string; changes: Change[]; dependencyIds: readonly string[] };
type Cascade = { targets: string[]; dependencyIds: string[] };

function same(left: unknown, right: unknown) {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

function stopCommandId({ commandId }: Stop, runId: string) {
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
  return { commandId, rootRunId, completedAt: audit.completedAt, changes, dependencyIds: audit.affectedDependencyIds };
}

function endedBeforeStop(repositories: AuthorityRepositories, stop: Stop, { envelope, lifecycle }: RunRecord) {
  return lifecycle.state === "terminal" && Date.parse(lifecycle.endedAt) <= Date.parse(stop.completedAt)
    && repositories.lifecycleJournal.getCommand(stopCommandId(stop, envelope.runId)) === undefined;
}

function followsCascade(repositories: AuthorityRepositories, stop: Stop, parentRunId: string, cascade: Cascade): boolean {
  return repositories.runs.listChildren(parentRunId).every(child => {
    const { runId } = child.envelope;
    if (Date.parse(child.createdAt) > Date.parse(stop.completedAt)) return true;
    const edge = repositories.dependencies.lifecycleEdgeForChild(parentRunId, runId);
    if (!edge) return false;
    if (edge.policy.cascadeCancel !== "cascade") return true;
    cascade.dependencyIds.push(edge.dependencyId);
    if (stop.changes.some(change => change.runId === runId)) cascade.targets.push(runId);
    else if (!endedBeforeStop(repositories, stop, child)) return false;
    return followsCascade(repositories, stop, runId, cascade);
  });
}

function matchesCascade(repositories: AuthorityRepositories, stop: Stop) {
  const cascade: Cascade = { targets: [stop.rootRunId], dependencyIds: [] };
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

function stoppedEarlier(repositories: AuthorityRepositories, { runId, before }: Change): boolean {
  const { lifecycleJournal, runs } = repositories;
  const claimed = lifecycleJournal.claimVersions(runId).filter(version => version <= before).at(-1);
  const run = runs.get(runId);
  if (!run || claimed === undefined) return false;
  for (let version = before; version > claimed; version--) {
    const command = lifecycleJournal.findRunRevision(runId, version);
    if (command?.operation === "transition") return authenticatedStop(repositories, run, command, version);
    if (command?.operation !== "renew-claim") return false;
  }
  return false;
}

function stoppedTarget(repositories: AuthorityRepositories, stop: Stop, change: Change, waiting: ReadonlySet<string>) {
  const { runId, before, after } = change, commandId = stopCommandId(stop, runId);
  if (after === before) return repositories.lifecycleJournal.getCommand(commandId) === undefined && stoppedEarlier(repositories, change);
  const entry = appliedLifecycleCommand(repositories, commandId);
  if (!entry || after !== before + 1 || entry.applied.runId !== runId || entry.applied.appliedVersion !== after) return false;
  const { command, applied: { terminal } } = entry, endedAt = stop.completedAt;
  const request = { commandId, runId, expectedVersion: before, lifecycle: { state: "terminal", outcome: "cancelled", endedAt },
    cancellationSource: { commandId: stop.commandId, rootRunId: stop.rootRunId } };
  return command.operation === "transition" && command.fence.kind === "version" && command.fence.expectedVersion === before
    && same(command.request, request)
    && (terminal === undefined || !waiting.has(runId) && same(terminal, { outcome: "cancelled", endedAt }));
}

export function authenticatedStop(repositories: AuthorityRepositories, run: RunRecord, command: ParkCommand, version: number): boolean {
  const { runId } = run.envelope, source = cancellationSource(command);
  const stop = source && auditedStop(repositories, source.commandId, source.rootRunId);
  if (!stop || command.commandId !== stopCommandId(stop, runId)) return false;
  const waiting = waitingRuns(repositories, run, stop.rootRunId);
  const change = stop.changes.find(entry => entry.runId === runId);
  return waiting !== undefined && change?.before === version - 1 && change.after === version
    && matchesCascade(repositories, stop) && stop.changes.every(entry => stoppedTarget(repositories, stop, entry, waiting));
}
