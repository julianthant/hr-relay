import { StartCommandRequestSchema, type CommandAuditRecord, type CommandRequest, type CommandResult } from "../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { StartCommandResultWireSchema, type StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import type { StartPlanRecord } from "../../../models/run/start-plan.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalCreateRunRequestSchema, CanonicalRecoverRunRequestSchema, CanonicalTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";

type Start = Extract<CommandRequest, { family: "start" }>;
type Applied = Extract<CommandResult, { state: "applied" | "already-applied" }>;
type Version = Readonly<{ before: number; after: number }>;
type Journal = AuthorityRepositories["lifecycleJournal"];
const CreationBinding = CanonicalCreateRunRequestSchema.pick({ sessionId: true, parent: true, workflow: true, dryRun: true }).strip();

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
  for (const { target, before, after } of changes) {
    const identity = canonicalJsonStringify(target);
    if (!targets.delete(identity)) throw new Error("start-command-result-target-mismatch");
    if (target.family === "run") members.set(target.runId, { before, after });
    else if (identity !== anchor || before !== request.target.expectedVersion || after !== before + 1) {
      throw new Error("start-command-result-target-mismatch");
    }
  }
  if (members.size === changes.length) throw new Error("start-command-result-target-mismatch");
  return members;
}

function nativeRunReceipt(journal: Journal, id: string, operation: "create" | "recover" | "transition") {
  const command = journal.getCommand(id), audit = journal.findAuditByCommand(id);
  if (command === undefined || !("kind" in command) || command.operation !== operation
    || audit === undefined || !("kind" in audit) || !same(audit.request, command) || audit.result.kind !== "run") {
    throw new Error("start-command-result-lifecycle-receipt-mismatch");
  }
  return { command, result: audit.result };
}

function assertStartSession(sessions: AuthorityRepositories["runSessions"], id: string, request: Start) {
  const session = sessions.get(id);
  if (session?.workflow !== request.target.workflowId || !same(session.origin, {
    kind: "start-plan", startPlanId: request.target.startPlanId, actorId: request.requestedBy,
  })) throw new Error("start-command-result-session-mismatch");
}

function createdRoots(repositories: AuthorityRepositories, request: Start, plan: StartPlanRecord, changes: ReadonlyMap<string, Version>) {
  const { lifecycleJournal, runSessions } = repositories;
  const roots = new Set<string>();
  let sessionId: string | undefined;
  for (let entry = 0; entry < plan.planned.length; entry += 1) {
    const id = lifecycleCommandId("operator-create", { commandId: request.commandId, entry });
    const { command, result } = nativeRunReceipt(lifecycleJournal, id, "create");
    const created = CreationBinding.parse(command.request);
    if (created.sessionId === undefined || created.parent !== undefined
      || created.workflow !== plan.workflowId || created.dryRun !== plan.dryRun || result.appliedVersion !== 1
      || changes.get(result.runId)?.before !== 0 || roots.has(result.runId)) throw new Error("start-command-result-created-run-mismatch");
    if (sessionId !== undefined && created.sessionId !== sessionId) throw new Error("start-command-result-session-mismatch");
    sessionId = created.sessionId;
    roots.add(result.runId);
  }
  if (sessionId !== undefined) assertStartSession(runSessions, sessionId, request);
  return roots;
}

function continuationParent(journal: Journal, commandId: string, runId: string): string {
  const origin = journal.findRunOrigin(runId);
  if (origin === undefined) throw new Error("start-command-result-continuation-mismatch");
  const { command, result } = nativeRunReceipt(journal, origin.commandId, "recover");
  const recovery = CanonicalRecoverRunRequestSchema.parse(command.request);
  if (result.runId !== runId || result.appliedVersion !== 1 || recovery.sourceCommandId !== commandId || recovery.continuationOwner === undefined) {
    throw new Error("start-command-result-continuation-mismatch");
  }
  return recovery.continuationOwner.runId;
}

function assertSupersession(journal: Journal, commandId: string, runId: string, version: Version) {
  const id = lifecycleCommandId("operator-supersede", { commandId, runId });
  const { command, result } = nativeRunReceipt(journal, id, "transition");
  const transition = CanonicalTransitionRequestSchema.parse(command.request);
  if (transition.runId !== runId || transition.expectedVersion !== version.before || result.runId !== runId
    || result.appliedVersion !== version.after || version.after !== version.before + 1
    || result.terminal?.outcome !== "superseded") throw new Error("start-command-result-supersession-mismatch");
}

function assertOtherRuns(repositories: AuthorityRepositories, request: Start, plan: StartPlanRecord,
  members: { roots: Set<string>; changes: ReadonlyMap<string, Version> }) {
  const { changes, roots } = members;
  const journal = repositories.lifecycleJournal, parents = new Map<string, string>();
  for (const { runId, version } of plan.planned.flatMap(item => item.supersedeTargets ?? [])) {
    if (changes.get(runId)?.before !== version) throw new Error("start-command-result-supersession-mismatch");
  }
  for (const [runId, version] of changes) {
    if (roots.has(runId)) continue;
    if (version.before !== 0) assertSupersession(journal, request.commandId, runId, version);
    else {
      if (plan.rerun?.continuation === undefined) throw new Error("start-command-result-created-run-mismatch");
      parents.set(runId, continuationParent(journal, request.commandId, runId));
    }
  }
  for (const runId of parents.keys()) {
    let current = runId;
    const chain = new Set<string>();
    while (!roots.has(current)) {
      const parent = parents.get(current);
      if (parent === undefined || chain.has(current)) throw new Error("start-command-result-continuation-mismatch");
      chain.add(current);
      current = parent;
    }
    for (const ancestor of chain) roots.add(ancestor);
  }
}

function assertRecordedStart(repositories: AuthorityRepositories, request: Start, audit: CommandAuditRecord) {
  const result = audit.result;
  if (result.state !== "applied" && result.state !== "already-applied") return;
  const plan = consumedPlan(repositories, request, audit.completedAt);
  const changes = runChanges(request, result, audit.versionChanges);
  const roots = createdRoots(repositories, request, plan, changes);
  assertOtherRuns(repositories, request, plan, { roots, changes });
}

export function createStartCommandResultQuery(database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot">, descriptors: { resolve(workflowId: string): unknown },
  heldStart: (commandId: string) => CommandRequest | undefined) {
  return (commandId: string): StartCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const request = StartCommandRequestSchema.safeParse(database.authority.commands.get(id) ?? heldStart(id));
      if (!request.success || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      if (descriptors.resolve(request.data.target.workflowId) === undefined) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined) return { state: "pending" };
      if (!same(audit.request, request.data)) throw new Error("start-command-result-request-mismatch");
      assertRecordedStart(database.authority, request.data, audit);
      return StartCommandResultWireSchema.parse({ state: "recorded", request: request.data, result: audit.result });
    });
  };
}
