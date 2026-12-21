import type { z } from "zod";
import { StartCommandResultWireSchema, startCommandFingerprint, type StartCommandResultWire } from "../../../models/dashboard/start-command-result.js";
import { deriveCanonicalInputDigest, type StartPlanRecord } from "../../../models/run/start-plan.js";
import type { CommandAuditRecord, StartCommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, type ActorId } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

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

function matchesCreatedRuns(authority: Authority, plan: StartPlanRecord, created: ReadonlyMap<string, number>): boolean {
  const firstId = created.keys().next().value;
  const sessionId = firstId === undefined ? undefined : authority.runs.get(firstId)?.sessionId;
  if (sessionId === undefined) return false;
  const session = authority.runSessions.get(sessionId);
  if (session?.workflow !== plan.workflowId || session.origin.kind !== "start-plan"
    || session.origin.startPlanId !== plan.startPlanId || session.origin.actorId !== plan.plannedBy
    || session.startedAt !== plan.consumedBy?.consumedAt) return false;
  const runs = authority.runs.listBySession(sessionId);
  if (runs.length !== created.size || runs.length !== plan.planned.length) return false;
  const planned = new Map(plan.planned.map(entry => [entry.itemId, entry]));
  return runs.every(({ envelope, input, version }) => {
    const createdVersion = created.get(envelope.runId);
    const entry = planned.get(envelope.itemId);
    if (entry === undefined || createdVersion === undefined) return false;
    planned.delete(envelope.itemId);
    return version >= createdVersion && envelope.parent === undefined
      && envelope.workflow === plan.workflowId && envelope.dryRun === plan.dryRun
      && envelope.configSnapshotId === plan.configSnapshotId && envelope.configFingerprint === plan.configFingerprint
      && envelope.contractFingerprint === plan.descriptorFingerprint && input.ingressSchemaHash === plan.ingressSchemaHash
      && input.parsed.schemaHash === plan.canonicalInputSchemaHash
      && deriveCanonicalInputDigest(input.parsed.value, input.parsed.protectedBindings) === entry.canonicalInputDigest
      && canonicalJsonStringify(input.workbookReferences ?? []) === canonicalJsonStringify(entry.workbookReferences ?? []);
  });
}

function matchesRunChanges(authority: Authority, plan: StartPlanRecord, changes: CommandAuditRecord["versionChanges"]): boolean {
  const superseded = new Map(plan.planned.flatMap(entry => entry.supersedeTargets ?? []).map(target => [target.runId, target.version]));
  const created = new Map<string, number>();
  for (const { target, before, after } of changes) {
    if (target.family !== "run") return false;
    const plannedVersion = superseded.get(target.runId);
    if (before === 0 && after > 0 && plannedVersion === undefined) created.set(target.runId, after);
    else if (plannedVersion !== undefined && after === plannedVersion + 1 && before === plannedVersion) superseded.delete(target.runId);
    else return false;
  }
  return superseded.size === 0 && matchesCreatedRuns(authority, plan, created);
}

function startReceipt(authority: Authority, request: StartRequest, audit: CommandAuditRecord, lookup: ReceiptLookup): StartCommandResultWire {
  const { result, versionChanges } = audit;
  if ((result.state !== "applied" && result.state !== "already-applied") || result.commandId !== request.commandId
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)) return { state: "unavailable" };
  const plan = authority.startPlans.get(request.target.startPlanId);
  if (plan === undefined || !matchesPlan(plan, request, lookup, audit.completedAt)) return { state: "unavailable" };
  const receipt = StartCommandResultWireSchema.safeParse({ state: "recorded", commandFingerprint: lookup.commandFingerprint,
    dryRun: plan.dryRun, result: { state: result.state, commandId: result.commandId, affectedTargets: result.affectedTargets } });
  if (!receipt.success || canonicalJsonStringify(versionChanges.map(change => change.target))
    !== canonicalJsonStringify(result.affectedTargets)) return { state: "unavailable" };
  const [consumption, ...runChanges] = versionChanges;
  if (consumption === undefined || canonicalJsonStringify(consumption.target) !== canonicalJsonStringify({ family: "start", ...request.target })
    || consumption.before !== request.target.expectedVersion || consumption.after !== plan.version
    || !matchesRunChanges(authority, plan, runChanges)) return { state: "unavailable" };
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
