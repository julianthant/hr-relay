import { assertOfflineMaintenanceForProcessRoot } from "../../storage/admission/process-root.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { type OfflineMaintenanceOperation } from "../../storage/admission/lifetime-lock.js";
import { probeStoppedProfileBrowsersClosed, type ProfileBrowserClosure } from "../../storage/maintenance/profile-inventory.js";
import { resolve } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { type Clock, systemClock, localDatePart } from "../../../rules/time/clock.js";
import { FingerprintSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { SpanEventWireSchema } from "../../../models/events/span-wire.js";
import { readTimelineRecords } from "../../storage/events/timeline-reader.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { copyStoppedSpanRoot } from "../../storage/sqlite/log-database-maintenance.js";
import { type RuntimeAdmission } from "../../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import { runQueuedSpanEvent } from "../commands/run-queued-span.js";

const NonNegativeIntSchema = z.number().int().nonnegative();

const SpanRootRepairRequestSchema = z.strictObject({
  runId: RunIdSchema,
});

const SpanRootRepairReportSchema = z.strictObject({
  state: z.enum(["repaired", "already-repaired"]),
  runId: RunIdSchema,
  workflow: WorkflowIdSchema,
  eventId: z.uuid(),
  repairedAt: z.iso.datetime({ offset: true }),
  sourceAuthorityGeneration: NonNegativeIntSchema,
  sourceAuthorityFingerprint: FingerprintSchema,
  priorCursor: NonNegativeIntSchema,
});
export type SpanRootRepairReport = z.infer<typeof SpanRootRepairReportSchema>;

const OfflineSpanRootRepairOptionsSchema = z.strictObject({
  stateRoot: z.string().min(1),
  authorityPath: z.string().min(1),
  processLockRoot: z.string().min(1),
  busyTimeoutMs: z.number().int().positive(),
});

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

function withoutProcessRepairFields(event: z.infer<typeof SpanEventWireSchema>): unknown {
  const { pid: _pid, repair: _repair, ...identity } = event as z.infer<typeof SpanEventWireSchema> & {
    readonly repair?: unknown;
  };
  return identity;
}

function publishRepairReceipt(database: AuthorityDatabase, authorityPath: string, stateRoot: string, eventId: SpanRootRepairReport["eventId"]): void {
  const root = database.authority.timelineEvents.get(eventId);
  if (root === undefined) throw new Error("span-root-repair-state-receipt-missing");
  copyStoppedSpanRoot(authorityPath, stateRoot, root);
}

type RepairRequest = z.infer<typeof SpanRootRepairRequestSchema>;
type RepairDatabase = Pick<AuthorityDatabase, "authority" | "getMeta">;

function repairSource(database: RepairDatabase, request: RepairRequest) {
  const run = database.authority.runs.get(request.runId);
  if (run === undefined) throw new Error(`span root repair run ${request.runId} does not exist`);
  if (run.sessionId === undefined) {
    throw new Error(`span root repair run ${request.runId} has no durable run session`);
  }
  const session = database.authority.runSessions.get(run.sessionId);
  if (session === undefined) throw new Error(`span root repair run ${request.runId} names a missing run session`);
  if (session.origin.kind !== "start-plan") {
    throw new Error(`span root repair run ${request.runId} was not started from a start plan`);
  }
  const plan = database.authority.startPlans.get(session.origin.startPlanId);
  if (plan === undefined) throw new Error(`span root repair run ${request.runId} names a missing start plan`);
  if (plan.consumedBy === undefined) {
    throw new Error(`span root repair run ${request.runId} names an unconsumed start plan`);
  }
  return { run, plan, session, actorId: session.origin.actorId, consumed: plan.consumedBy };
}

function matchesStartCommand(command: CommandRequest, { plan, actorId }: ReturnType<typeof repairSource>) {
  return command.family === "start" && command.type === "start-run"
    && command.target.startPlanId === plan.startPlanId && command.target.workflowId === plan.workflowId
    && command.target.expectedVersion === plan.version - 1
    && command.payload.descriptorFingerprint === plan.descriptorFingerprint
    && command.payload.configFingerprint === plan.configFingerprint
    && command.payload.ingressSchemaHash === plan.ingressSchemaHash
    && command.payload.canonicalInputSchemaHash === plan.canonicalInputSchemaHash
    && command.payload.inputFingerprint === plan.inputFingerprint && command.requestedBy === actorId;
}

function requireStartOwner(database: RepairDatabase, request: RepairRequest, source: ReturnType<typeof repairSource>) {
  const { consumed } = source;
  const command = database.authority.commands.get(consumed.commandId);
  const audit = database.authority.commandAudits.findByCommand(consumed.commandId);
  if (command === undefined || !matchesStartCommand(command, source)
    || audit === undefined || !sameJson(audit.request, command) || audit.completedAt !== consumed.consumedAt
    || audit.result.state !== "applied"
    || !audit.result.affectedTargets.some(target => target.family === "run" && target.runId === request.runId)
    || !audit.versionChanges.some(change => change.target.family === "run"
      && change.target.runId === request.runId && change.before === 0 && change.after === 1)) {
    throw new Error(`span root repair run ${request.runId} has no exact settled start command owner`);
  }
}

function reconstructQueue(database: RepairDatabase, request: RepairRequest) {
  const source = repairSource(database, request);
  requireStartOwner(database, request, source);
  const { run, session, actorId, plan } = source;
  const matches = plan.planned.filter((candidate) => candidate.itemId===run.envelope.itemId
    && sameJson(candidate.rawInput,run.input.raw) && sameJson(candidate.input,run.input.parsed));
  if (matches.length !== 1 || matches[0] === undefined) {
    throw new Error(
      `span root repair run ${request.runId} has ${String(matches.length)} matching planned entries; exactly one is required`,
    );
  }
  const planned = matches[0];
  const envelope = run.envelope;
  const bindings = [
    ["workflow", session.workflow, envelope.workflow],
    ["session start", session.startedAt, envelope.enqueuedAt],
    ["plan workflow", plan.workflowId, envelope.workflow],
    ["planned item", planned.itemId, envelope.itemId],
    ["descriptor version", plan.descriptorVersion, envelope.descriptorVersion],
    ["descriptor fingerprint", plan.descriptorFingerprint, envelope.contractFingerprint],
    ["config fingerprint", plan.configFingerprint, envelope.configFingerprint],
    ["config snapshot", plan.configSnapshotId, envelope.configSnapshotId],
    ["shape", plan.shape, envelope.shape],
    ["priority", plan.priority, envelope.priority],
    ["dry-run", plan.dryRun, envelope.dryRun],
    ["actor", plan.plannedBy, actorId],
  ] as const;
  const mismatch = bindings.find(([, left, right]) => !sameJson(left, right));
  if (mismatch !== undefined) {
    throw new Error(`span root repair run ${request.runId} disagrees with its ${mismatch[0]} authority`);
  }
  if (!sameJson(plan.resolvedInstance, envelope.resolvedInstance)
    || !sameJson(planned.rawInput, run.input.raw)
    || !sameJson(planned.input, run.input.parsed)) {
    throw new Error(`span root repair run ${request.runId} disagrees with its planned input or instance authority`);
  }
  const queued = runQueuedSpanEvent({
    run,
    actorId,
    title: planned.title,
    ...(planned.subtitle === undefined ? {} : { subtitle: planned.subtitle }),
  });
  return { queued, planned };
}

export class OfflineSpanRootRepairService {
  readonly #browserClosure: ProfileBrowserClosure;
  readonly #runtimeAdmission: RuntimeAdmission;
  readonly #authorityPath: string;
  readonly #processLockRoot: string;
  readonly #busyTimeoutMs: number;
  readonly #clock: Clock;
  readonly #pid: number;

  constructor(
    browserClosure: ProfileBrowserClosure,
    runtimeAdmission: RuntimeAdmission,
    input: unknown,
    { clock = systemClock, pid = process.pid }: { clock?: Clock; pid?: number } = {}
  ) {
    this.#browserClosure = browserClosure;
    this.#runtimeAdmission = requireRuntimeAdmission(runtimeAdmission);
    this.#runtimeAdmission.checks.assertExclusive();
    const options = OfflineSpanRootRepairOptionsSchema.parse(input);
    this.#authorityPath = resolve(options.authorityPath);
    this.#processLockRoot = resolve(options.processLockRoot);
    this.#busyTimeoutMs = options.busyTimeoutMs;
    this.#clock = clock;
    this.#pid = z.number().int().positive().parse(pid);

  }

  #repairRoot(database: RepairDatabase, request: RepairRequest,
    before: { authorityGeneration: number; authorityContentFingerprint: string }) {
    const { queued, planned } = reconstructQueue(database, request);
    const after = database.getMeta();
    if (before.authorityGeneration !== after.authorityGeneration) {
      throw new Error("timeline root repair authority changed during reconstruction");
    }
    const history = readTimelineRecords(database.authority.timelineEvents, 0, request.runId);
    const roots = history.records.filter((row) => row.payload.kind === "span" && row.payload.event.t === "run.queued");
    const matches = (root: z.infer<typeof SpanEventWireSchema>) => [queued, { ...queued, title: planned.title,
      ...(planned.subtitle === undefined ? {} : { subtitle: planned.subtitle }) }].some(candidate =>
      sameJson(withoutProcessRepairFields(root), withoutProcessRepairFields(SpanEventWireSchema.parse({ ...candidate, pid: this.#pid }))));
    if (roots.length > 0) {
      const row = roots[0];
      const root = row?.payload.kind === "span" ? row.payload.event : undefined;
      if (roots.length === 1 && root?.t === "run.queued"
        && root.repair?.kind === "timeline-authority-reconstruction"
        && matches(root)) {
        const { kind: _kind, ...evidence } = root.repair;
        return SpanRootRepairReportSchema.parse({ state: "already-repaired", runId: request.runId,
          workflow: root.workflow, eventId: row?.eventId, ...evidence });
      }
      throw new Error(`span root repair run ${request.runId} already has ${String(roots.length)} queue root(s)`);
    }
    if (history.records.length === 0 && !database.authority.runStateFacts.list(request.runId).some(({ fact }) => fact.kind === "claimed")) {
      throw new Error(`span root repair run ${request.runId} has no prior run evidence or claim`);
    }
    const now = this.#clock.now();
    const repair = { kind: "timeline-authority-reconstruction" as const,
      repairedAt: now.toISOString(), sourceAuthorityGeneration: before.authorityGeneration,
      sourceAuthorityFingerprint: before.authorityContentFingerprint, priorCursor: history.cursor };
    const eventId = lifecycleCommandId("timeline-root-repair", request.runId);
    database.authority.timelineEvents.append({ schemaVersion: 1, eventId,
      workflow: queued.workflow, scope: { kind: "run", runId: request.runId },
      occurredAt: queued.ts, recordedAt: repair.repairedAt, retentionDate: localDatePart(now),
      payload: { kind: "span", event: { ...queued, pid: this.#pid, repair } }, source: { kind: "native" } });
    const { kind: _kind, ...evidence } = repair;
    return SpanRootRepairReportSchema.parse({ state: "repaired", runId: request.runId,
      workflow: queued.workflow, eventId, ...evidence });
  }

  async repair(input: unknown, admission: OfflineMaintenanceOperation): Promise<SpanRootRepairReport> {
    this.#runtimeAdmission.machine.assertOfflineMaintenance(admission);
    admission.consume();
    let outcome: { report: SpanRootRepairReport } | { error: unknown };
    let stopped: RuntimeAdmission | undefined;
    try {
      stopped = this.#runtimeAdmission.stopped.forStoppedMaintenance(admission);
      assertOfflineMaintenanceForProcessRoot(admission, this.#processLockRoot);
      const request = SpanRootRepairRequestSchema.parse(input);
      await probeStoppedProfileBrowsersClosed(stopped,this.#clock,this.#browserClosure);

      const before = AuthorityDatabase.stopped.inspectAuthorityReadIdentityReadOnly(
        stopped,
        this.#authorityPath,
        this.#busyTimeoutMs,
      );
      const database = AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: {
        path: this.#authorityPath,
        busyTimeoutMs: this.#busyTimeoutMs,
        migrationOwner: "span-root-repair",
      }, operation: admission, clock: this.#clock });
      try {
        const report = database.withAuthorityTransaction(() => this.#repairRoot(database, request, before));
        publishRepairReceipt(database, this.#authorityPath, stopped.stateRoot, report.eventId);
        outcome = { report };
      } catch (error) { outcome = { error }; }
      try { database.close(); }
      catch (error) { throw retainAuthoritySourceClosure("error" in outcome ? [outcome.error, error] : [error], { database, admission: stopped, restore: admission }); }
    } catch (error) { outcome = { error }; }
    if ("error" in outcome && hasUnprovedSourceClosure(outcome.error)) {
      throw retainAuthoritySourceClosure([outcome.error], { admission: stopped ?? this.#runtimeAdmission, restore: admission });
    }
    try { if (stopped !== this.#runtimeAdmission) stopped?.release(); admission.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure("error" in outcome ? [outcome.error, cleanup] : [cleanup], { admission: stopped ?? this.#runtimeAdmission, restore: admission }); }
    if ("error" in outcome) {
      if (outcome.error instanceof Error) throw outcome.error;
      throw new Error("span-root-repair-failed", { cause: outcome.error });
    }
    return outcome.report;
  }
}
