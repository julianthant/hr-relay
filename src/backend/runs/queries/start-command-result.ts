import type { z } from "zod";
import { StartCommandResultWireSchema, startCommandFingerprint, type StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import { deriveCanonicalInputDigest, type StartPlanRecord } from "../../../models/run/start-plan.js";
import type { RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import type { CommandAuditRecord, StartCommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, PositiveIntSchema, type ActorId } from "../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { RetainedCreateRunRequestSchema, validateNativeLifecycleRequest } from "../../storage/sqlite/native-lifecycle-request.js";
import { CanonicalRecoverRunRequestSchema, CanonicalTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";

type StartRequest = z.infer<typeof StartCommandRequestSchema>;
type ReceiptLookup = Readonly<{ commandId: string; actorId: ActorId; commandFingerprint: string; dryRun: boolean }>;
type Authority = AuthorityDatabase["authority"];

function matchesPlan(plan: StartPlanRecord, request: StartRequest, lookup: ReceiptLookup, completedAt: string): boolean {
  const { target, payload } = request;
  return plan.startPlanId === target.startPlanId && plan.workflowId === target.workflowId
    && plan.plannedBy === lookup.actorId && plan.dryRun === lookup.dryRun
    && plan.version === target.expectedVersion + 1 && plan.consumedBy?.commandId === request.commandId
    && plan.consumedBy.consumedAt === completedAt && plan.planned.length > 0
    && plan.descriptorFingerprint === payload.descriptorFingerprint && plan.configFingerprint === payload.configFingerprint
    && plan.ingressSchemaHash === payload.ingressSchemaHash && plan.canonicalInputSchemaHash === payload.canonicalInputSchemaHash
    && plan.inputFingerprint === payload.inputFingerprint;
}

type PlannedEntry = StartPlanRecord["planned"][number];
type RunChange = CommandAuditRecord["versionChanges"][number];
type SupersedeTarget = NonNullable<PlannedEntry["supersedeTargets"]>[number];

function same(left: unknown, right: unknown): boolean {
  return canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);
}

function lifecycleEvidence(authority: Authority, id: string, operation: "create" | "transition" | "retry" | "recover") {
  const command = authority.lifecycleJournal.getCommand(id);
  const audit = authority.lifecycleJournal.findAuditByCommand(id);
  if (command === undefined || !("kind" in command) || command.operation !== operation || command.commandId !== id
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run"
    || !same(audit.request, command)) return undefined;
  validateNativeLifecycleRequest(command);
  return { command, result: audit.result };
}

function matchesPlannedInput(plan: StartPlanRecord, entry: PlannedEntry, run: RunRecord): boolean {
  const { envelope, input } = run;
  return envelope.parent === undefined && envelope.itemId === entry.itemId
    && envelope.workflow === plan.workflowId && envelope.dryRun === plan.dryRun
    && envelope.configSnapshotId === plan.configSnapshotId && envelope.configFingerprint === plan.configFingerprint
    && envelope.contractFingerprint === plan.descriptorFingerprint && input.ingressSchemaHash === plan.ingressSchemaHash
    && input.parsed.schemaHash === plan.canonicalInputSchemaHash
    && deriveCanonicalInputDigest(input.parsed.value, input.parsed.protectedBindings) === entry.canonicalInputDigest
    && same(input.workbookReferences ?? [], entry.workbookReferences ?? []);
}

function matchesCreatePlanBinding(plan: StartPlanRecord, request: z.infer<typeof RetainedCreateRunRequestSchema>): boolean {
  return request.workflow === plan.workflowId && request.dryRun === plan.dryRun
    && request.configSnapshotId === plan.configSnapshotId && request.configFingerprint === plan.configFingerprint
    && request.contractFingerprint === plan.descriptorFingerprint;
}

function matchesCreatedRun(plan: StartPlanRecord, entry: PlannedEntry, run: RunRecord, creation: NonNullable<ReturnType<typeof lifecycleEvidence>>): boolean {
  const request = RetainedCreateRunRequestSchema.parse(creation.command.request);
  return creation.result.appliedVersion === 1 && creation.result.terminal === undefined
    && same(creation.result.continuation, plan.rerun?.continuation)
    && same(request.continuation, plan.rerun?.continuation)
    && request.parent === undefined && request.retryOf === run.envelope.retryOf
    && request.sessionId === run.sessionId && request.matchKey === entry.matchKey && request.appVersion === run.appVersion
    && matchesCreatePlanBinding(plan, request)
    && same(request.input, valueFreeProtectedData(run.input, retainedRunProtectedBindings(run)));
}

function matchesSuccessorAudit(authority: Authority, source: NonNullable<ReturnType<Authority["commands"]["readForNotice"]>>,
  target: { family: "run"; runId: string }): boolean {
  const audit = authority.commandAudits.findByCommand(source.request.commandId);
  if (audit === undefined || !same(audit.request, source.request) || !same(audit.result, source.result)) return false;
  const changes = audit.versionChanges.filter(change => same(change.target, target));
  return changes.length === 1 && changes[0]?.before === 0 && changes[0].after === 1;
}

function matchesSuccessorResult(result: CommandAuditRecord["result"] | undefined, commandId: string,
  target: { family: "run"; runId: string }): boolean {
  return result?.state === "applied" && result.commandId === commandId
    && result.affectedTargets.filter(affected => same(affected, target)).length === 1;
}

function matchesSuccessorCommand(authority: Authority, runId: string, previousId: string,
  origin: NonNullable<ReturnType<Authority["lifecycleJournal"]["findRunOrigin"]>>): boolean {
  const request = CanonicalRecoverRunRequestSchema.parse(origin.request);
  if (request.runId !== previousId) return false;
  if (request.sourceCommandId === undefined) return false;
  const source = authority.commands.readForNotice(request.sourceCommandId);
  const type = origin.operation === "retry" ? "retry" : "recover-run";
  const target = { family: "run" as const, runId };
  return origin.commandId === lifecycleCommandId(`operator-${type}`, request.sourceCommandId)
    && source?.state === "succeeded" && source.request.family === "run" && source.request.type === type
    && source.request.commandId === request.sourceCommandId && source.request.target.runId === request.runId
    && source.request.target.expectedVersion === request.expectedVersion
    && matchesSuccessorResult(source.result, request.sourceCommandId, target)
    && matchesSuccessorAudit(authority, source, target);
}

function mismatchesSuccessorLineage(previous: RunRecord, envelope: RunRecord["envelope"]): boolean {
  return envelope.parent !== undefined || previous.envelope.parent !== undefined
    || previous.envelope.attempt >= envelope.attempt || previous.envelope.itemId !== envelope.itemId
    || previous.envelope.workflow !== envelope.workflow || previous.envelope.dryRun !== envelope.dryRun
    || previous.lifecycle.state !== "terminal";
}

function matchesSuccessor(authority: Authority, members: ReadonlyMap<string, RunRecord>, run: RunRecord): boolean {
  const { envelope } = run;
  const previous = envelope.retryOf === undefined ? undefined : members.get(envelope.retryOf);
  if (previous === undefined || mismatchesSuccessorLineage(previous, envelope)) return false;
  const origin = authority.lifecycleJournal.findRunOrigin(envelope.runId);
  if (origin?.operation !== "retry" && origin?.operation !== "recover") return false;
  const evidence = lifecycleEvidence(authority, origin.commandId, origin.operation);
  if (evidence?.result.runId !== envelope.runId || evidence.result.appliedVersion !== 1 || evidence.result.terminal !== undefined
    || !same(origin, evidence.command)) return false;
  return matchesSuccessorCommand(authority, envelope.runId, previous.envelope.runId, origin);
}

function matchesSession(authority: Authority, plan: StartPlanRecord, roots: readonly RunRecord[]): boolean {
  const sessionId = roots[0]?.sessionId;
  if (sessionId === undefined || roots.some(run => run.sessionId !== sessionId)) return false;
  const session = authority.runSessions.get(sessionId);
  if (session?.workflow !== plan.workflowId || session.origin.kind !== "start-plan"
    || session.origin.startPlanId !== plan.startPlanId || session.origin.actorId !== plan.plannedBy
    || session.startedAt !== plan.consumedBy?.consumedAt) return false;
  const rootIds = new Set(roots.map(run => run.envelope.runId));
  const members = new Map(authority.runs.listBySession(sessionId).map(run => [run.envelope.runId, run]));
  return rootIds.size === roots.length && roots.every(run => same(members.get(run.envelope.runId), run))
    && [...members.values()].every(run => run.sessionId === sessionId
      && (rootIds.has(run.envelope.runId) || matchesSuccessor(authority, members, run)));
}

function matchesPositiveBefore(before: RunChange["before"], expected: SupersedeTarget["version"]): boolean {
  const recorded = PositiveIntSchema.safeParse(before);
  return recorded.success && recorded.data === expected;
}

function matchesSupersessionRevision(change: RunChange, target: SupersedeTarget): boolean {
  const { runId, version } = target;
  const nextVersion = version + 1;
  return same(change.target, { family: "run", runId }) && matchesPositiveBefore(change.before, version) && change.after === nextVersion;
}

function matchesSupersession(authority: Authority, plan: StartPlanRecord, itemId: PlannedEntry["itemId"],
  { change, target }: { change: RunChange; target: SupersedeTarget }): boolean {
  const { runId, version } = target;
  if (!matchesSupersessionRevision(change, target)) return false;
  const commandId = lifecycleCommandId("operator-supersede", { commandId: plan.consumedBy?.commandId, runId });
  const evidence = lifecycleEvidence(authority, commandId, "transition");
  const endedAt = plan.consumedBy?.consumedAt;
  const terminal = { outcome: "superseded", endedAt };
  const run = authority.runs.get(runId);
  return evidence !== undefined && evidence.result.runId === runId && evidence.result.appliedVersion === change.after
    && same(evidence.result.terminal, terminal)
    && same(CanonicalTransitionRequestSchema.parse(evidence.command.request),
      { commandId, runId, expectedVersion: version, lifecycle: { state: "terminal", ...terminal } })
    && run?.envelope.runId === runId && run.envelope.workflow === plan.workflowId && run.envelope.itemId === itemId
    && run.envelope.traceId === target.traceId && run.envelope.attempt === target.attempt;
}

function readCreatedRoot(authority: Authority, plan: StartPlanRecord, byRun: ReadonlyMap<string, RunChange>,
  { commandId, index, entry }: { commandId: string; index: number; entry: PlannedEntry }): RunRecord | undefined {
  const createId = lifecycleCommandId("operator-create", { commandId, entry: index });
  const creation = lifecycleEvidence(authority, createId, "create");
  if (creation === undefined) return undefined;
  const { runId } = creation.result;
  const change = byRun.get(runId);
  const run = authority.runs.get(runId);
  if (change?.before !== 0 || change.after !== creation.result.appliedVersion || run?.envelope.runId !== runId
    || !matchesPlannedInput(plan, entry, run) || !matchesCreatedRun(plan, entry, run, creation)
    || !same(authority.lifecycleJournal.findRunOrigin(runId), creation.command)) return undefined;
  return run;
}

function matchesRunChanges(authority: Authority, plan: StartPlanRecord, commandId: string, changes: readonly RunChange[]): boolean {
  const byRun = new Map(changes.flatMap(change => change.target.family === "run" ? [[change.target.runId, change] as const] : []));
  if (byRun.size !== changes.length || new Set(plan.planned.map(entry => entry.itemId)).size !== plan.planned.length) return false;
  const roots: RunRecord[] = [];
  for (const [index, entry] of plan.planned.entries()) {
    for (const target of entry.supersedeTargets ?? []) {
      const change = byRun.get(target.runId);
      if (change === undefined || !matchesSupersession(authority, plan, entry.itemId, { change, target })) return false;
      byRun.delete(target.runId);
    }
    const run = readCreatedRoot(authority, plan, byRun, { commandId, index, entry });
    if (run === undefined) return false;
    roots.push(run);
    byRun.delete(run.envelope.runId);
  }
  return byRun.size === 0 && matchesSession(authority, plan, roots);
}

function startReceipt(authority: Authority, request: StartRequest, audit: CommandAuditRecord, lookup: ReceiptLookup): StartCommandResultWire {
  const { result, versionChanges } = audit;
  if ((result.state !== "applied" && result.state !== "already-applied") || result.commandId !== request.commandId
    || audit.affectedDependencyIds.length !== 0 || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)) return { state: "unavailable" };
  const plan = authority.startPlans.get(request.target.startPlanId);
  if (plan === undefined || !matchesPlan(plan, request, lookup, audit.completedAt)) return { state: "unavailable" };
  const receipt = StartCommandResultWireSchema.safeParse({ state: "recorded", commandFingerprint: lookup.commandFingerprint,
    dryRun: plan.dryRun, result: { state: result.state, commandId: result.commandId, affectedTargets: result.affectedTargets } });
  if (!receipt.success || !same(versionChanges.map(change => change.target), result.affectedTargets)) return { state: "unavailable" };
  const [consumption, ...runChanges] = versionChanges;
  if (consumption === undefined || canonicalJsonStringify(consumption.target) !== canonicalJsonStringify({ family: "start", ...request.target })
    || !matchesPositiveBefore(consumption.before, request.target.expectedVersion) || consumption.after !== plan.version
    || !matchesRunChanges(authority, plan, request.commandId, runChanges)) return { state: "unavailable" };
  return receipt.data;
}

export function createStartCommandResultQuery(database: AuthorityDatabase) {
  return (lookup: ReceiptLookup): StartCommandResultWire => {
    const id = CommandIdSchema.parse(lookup.commandId);
    return database.withAuthorityReadSnapshot(() => {
      const notice = database.authority.commands.readForNotice(id);
      const request = notice?.request;
      if (notice?.state !== "succeeded" || request?.family !== "start" || request.source !== "dashboard"
        || request.commandId !== id || request.requestedBy !== lookup.actorId
        || startCommandFingerprint(request) !== lookup.commandFingerprint) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      return audit === undefined ? { state: "unavailable" } : startReceipt(database.authority, request, audit, lookup);
    });
  };
}
