import type { z } from "zod";
import { RunExistenceSchema, type RunExistence } from "../../../models/config/authority.js";
import type { RuntimeConfigClaimToken } from "../../../models/config/runtime-generation.js";
import type { RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandFenceSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { CommandIdSchema, FingerprintSchema, NodeIdSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { localDatePart } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { createNoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalCreateRunRequestSchema, CanonicalListRunsRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { runRuntimeMatches } from "./run-claim-admission.js";
import { type RunLifecycleOperationSchema as RunLifecycleCommandOperationSchema } from "../../../models/run/lifecycle-command.js";
import type { RunRecordServiceDependencies, RunMutationOutcome } from "./run-record-service.js";

export type LifecycleOperation = z.infer<typeof RunLifecycleCommandOperationSchema>;
export type LifecycleFence = z.input<typeof RunLifecycleCommandFenceSchema>;
export type LifecycleJournalInspection =
  | Readonly<{ state: "new"; command: z.infer<typeof RunLifecycleCommandRecordSchema> }>
  | Readonly<{ state: "divergent" }>
  | Readonly<{
      state: "replay";
      command: z.infer<typeof RunLifecycleCommandRecordSchema>;
      result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"];
    }>;


export class RunJournal {
  constructor(
    protected readonly dependencies: RunRecordServiceDependencies,
    protected readonly hooks?: Readonly<{ afterCreateReservation?: () => void }>,
  ) {}

  read(input: string): RunExistence {
    const runId = RunIdSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const { runs, deletedRuns } = this.dependencies.database.authority;
      const tombstone = deletedRuns.get(runId);
      const run = runs.get(runId);
      if (tombstone !== undefined && run !== undefined) throw new Error(`run ${runId} has both lifecycle authority and a tombstone`);
      if (tombstone !== undefined) return RunExistenceSchema.parse({ state: "deleted", tombstone });
      if (run === undefined) return RunExistenceSchema.parse({ state: "absent", runId });
      return RunExistenceSchema.parse({ state: "present", run, disposition: "live" });
    });
  }

  withRunTreeSnapshot<Result>(runIds: readonly string[], read: (runs: readonly RunRecord[]) => Result): Result {
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const selected = new Map<string, RunRecord>();
      for (const input of new Set(runIds)) {
        const root = this.read(input);
        if (root.state !== "present" || root.disposition !== "live") throw new Error(`run ${input} has no live canonical row: run-tree-source-unavailable`);
        selected.set(root.run.envelope.runId, root.run);
        for (const child of this.dependencies.database.authority.runs.listChildren(root.run.envelope.runId)) {
          const current = this.read(child.envelope.runId);
          if (current.state !== "present" || current.disposition !== "live") throw new Error("run-tree-child-unavailable");
          selected.set(current.run.envelope.runId, current.run);
        }
      }
      return read([...selected.values()]);
    });
  }

  list(input: z.input<typeof CanonicalListRunsRequestSchema>) {
    const request = CanonicalListRunsRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const database = this.dependencies.database;
      const generation = database.getMeta().authorityGeneration;
      const cursor = request.cursor;
      if (cursor !== undefined && (cursor.generation !== generation
        || cursor.workflow !== request.workflow || cursor.disposition !== request.disposition)) {
        return { state: "refused" as const, refusal: { reason: "cursor-stale" as const } };
      }
      const offset = cursor === undefined ? 0 : cursor.offset;
      const rows = database.authority.runs.listPage({ offset, limit: request.limit + 1,
        ...(request.workflow === undefined ? {} : { workflow: request.workflow }) });
      const page = rows.slice(0, request.limit);
      return {
        state: "listed" as const,
        rows: page,
        ...(rows.length <= request.limit ? {} : {
          cursor: { generation, offset: offset + page.length, disposition: request.disposition,
            ...(request.workflow === undefined ? {} : { workflow: request.workflow }) },
        }),
      };
    });
  }

  protected runtimeMatches(token: RuntimeConfigClaimToken): boolean {
    return runRuntimeMatches(this.dependencies.database.authority, token);
  }

  protected inspectJournal(
    repositories: AuthorityRepositories,
    operation: LifecycleOperation,
    request: unknown,
    fence: LifecycleFence,
  ): LifecycleJournalInspection {
    const parsedFence = RunLifecycleCommandFenceSchema.parse(fence);
    const commandId = CommandIdSchema.parse((request as { commandId?: unknown }).commandId);
    let fingerprintInput = request;
    if (operation === "create") {
      const create = CanonicalCreateRunRequestSchema.parse(request);
      fingerprintInput = valueFreeProtectedData(create, retainedRunProtectedBindings({
        envelope: { workflow: create.workflow }, input: create.input,
      }));
    }
    const requestFingerprint = FingerprintSchema.parse(sha256Hex(
      `hrauto:run-lifecycle-command:v1\0${operation}\0${canonicalJsonStringify(fingerprintInput)}`,
    ));
    const existing = repositories.lifecycleJournal.getCommand(commandId);
    const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
    if (existing === undefined) {
      if (audit !== undefined) throw new Error(`run lifecycle command ${commandId} has an audit without its command`);
      return {
        state: "new",
        command: RunLifecycleCommandRecordSchema.parse({
          kind: "run-lifecycle",
          commandId,
          operation,
          requestFingerprint,
          request: fingerprintInput,
          fence: parsedFence,
          recordedAt: this.dependencies.clock.now().toISOString(),

        }),
      };
    }
    if (!("kind" in existing) || existing.kind !== "run-lifecycle"
      || existing.operation !== operation
      || existing.requestFingerprint !== requestFingerprint
      || canonicalJsonStringify(existing.request) !== canonicalJsonStringify(fingerprintInput)
      || canonicalJsonStringify(existing.fence) !== canonicalJsonStringify(parsedFence)) {
      return { state: "divergent" };
    }
    if (audit === undefined) throw new Error(`run lifecycle command ${commandId} has no audit`);
    if (!("kind" in audit) || audit.kind !== "run-lifecycle"
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(existing)) {
      throw new Error(`run lifecycle command ${commandId} has a mismatched audit`);
    }
    return { state: "replay", command: existing, result: audit.result };
  }

  private recordLifecycleEvent(repositories: AuthorityRepositories, operation: LifecycleOperation,
    commandId: string, run: RunRecord): void {
    this.recordRefresh(repositories, operation, run);
    if (["claim-next", "transition", "worker-transition", "terminalize", "requeue", "recover-crash"].includes(operation)) {
      const lifecycle = run.lifecycle;
      if (lifecycle.state === "parked-write") {
        return this.recordParked(repositories, commandId, run, lifecycle);
      }
      const event = operation === "claim-next" && lifecycle.state === "claimed"
        ? { t: "run.claimed", workerId: lifecycle.workerId, claimGeneration: run.claimGeneration }
        : lifecycle.state === "terminal"
          ? { t: "span.ended", kind: "run", outcome: lifecycle.outcome,
              ...(run.completion === undefined ? {} : run.completion.claim),
              ...(lifecycle.outcome === "failed" ? { failureId: lifecycle.failureId } : {}) }
          : lifecycle.state === "parked-gate"
            ? { t: "gate.opened", gate: lifecycle.gateId }
            : operation === "requeue" && lifecycle.state === "queued" && lifecycle.requeuedFrom !== undefined
              ? { t: "run.requeued", cause: lifecycle.requeuedFrom, nextAttempt: run.envelope.attempt }
              : undefined;
      if (event !== undefined) {
        const now = this.dependencies.clock.now();
        const occurredAt = lifecycleInstant(run);
        repositories.timelineEvents.append({ schemaVersion: 1,
          eventId: lifecycleCommandId("timeline-lifecycle", commandId),
          workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId },
          occurredAt, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
          source: { kind: "native" }, payload: { kind: "span", event: {
            ...event, pid: this.dependencies.lifecycleEventProcessId ?? process.pid, ts: occurredAt, workflow: run.envelope.workflow,
            runId: run.envelope.runId, attempt: run.envelope.attempt,
            traceId: run.envelope.traceId, spanPath: run.envelope.traceId,
          } },
        });
      }
    }
  }

  private recordRefresh(repositories: AuthorityRepositories, operation: LifecycleOperation, run: RunRecord) {
    if (operation === "terminalize" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done"
      && run.delegationRefresh !== undefined) {
      const initial = repositories.runResults.getInitialSettlement(run.envelope.runId);
      const descriptor = this.dependencies.resolveDescriptor?.(run.envelope.workflow);
      const authorization = descriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(descriptor, run);
      const accounting = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, run);
      const nodeId = accounting?.recompute.at(-1);
      if (initial !== undefined && initial.run.version < run.version && nodeId !== undefined)
        createNoteTimelineWriter({ repository: repositories.timelineEvents, clock: this.dependencies.clock }).emitRunLog({
          workflow: run.envelope.workflow, level: "step", message: "Member retry updated this outcome. The earlier receipt is retained.",
          address: { runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
            spanPath: taskSpanPath(run.envelope.traceId, NodeIdSchema.parse(nodeId), 1, run.claimGeneration) },
        }, run);
    }
  }

  private recordParked(repositories: AuthorityRepositories, commandId: string, run: RunRecord,
    lifecycle: Extract<RunRecord["lifecycle"], { state: "parked-write" }>) {
    const intent = repositories.writeIntents.get(lifecycle.writeIntentId);
    if (intent === undefined || (intent.status !== "parked" && intent.status !== "attempting")
      || intent.generation !== lifecycle.intentGeneration
      || intent.workflowId !== run.envelope.workflow || intent.itemId !== run.envelope.itemId
      || intent.bindingProof.runId !== intent.runId || intent.bindingProof.attempt !== intent.runAttempt) {
      throw new Error("timeline-parked-write-owner-mismatch");
    }
    const owner = repositories.runs.get(intent.runId);
    if (owner === undefined || owner.envelope.workflow !== intent.workflowId || owner.envelope.itemId !== intent.itemId
      || owner.envelope.attempt < intent.runAttempt) throw new Error("timeline-parked-write-owner-mismatch");
    const nodeId = parkedNode(owner.envelope.traceId, intent.bindingProof.afterPrepareSpanPath);
    const now = this.dependencies.clock.now();
    repositories.timelineEvents.append({ schemaVersion: 1,
      eventId: lifecycleCommandId("timeline-lifecycle", commandId),
      workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId },
      occurredAt: lifecycle.parkedAt, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
      source: { kind: "native" }, payload: { kind: "write-parked", workflow: run.envelope.workflow,
        runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
        nodeId, writeIntentId: intent.writeIntentId, generation: intent.generation },
    });
  }

  protected recordJournal(
    repositories: AuthorityRepositories,
    command: z.infer<typeof RunLifecycleCommandRecordSchema>,
    result: z.input<typeof RunLifecycleCommandAuditRecordSchema>["result"],
    previousLifecycle?: RunRecord["lifecycle"],
  ): void {
    if (result.kind === "run") {
      const run = repositories.runs.get(result.runId);
      if (run === undefined) throw new Error("timeline-lifecycle-owner-missing");
      if (previousLifecycle === undefined
        || canonicalJsonStringify(previousLifecycle) !== canonicalJsonStringify(run.lifecycle)) {
        this.recordLifecycleEvent(repositories, command.operation, command.commandId, run);
      }
    }
    repositories.lifecycleJournal.insertCommand(command);
    repositories.lifecycleJournal.insertAudit({
      kind: "run-lifecycle",
      auditId: command.commandId,
      request: command,
      result,
      completedAt: this.dependencies.clock.now().toISOString(),
    });
    const presentation = typeof command.request === "object" && command.request !== null && "displayName" in command.request;
    if (result.kind === "run" && !presentation) {
      this.dependencies.database.runLifecycle.settleLifecycleTerminalEvidence(command.commandId);
      const run = repositories.runs.get(result.runId);
      if (run?.lifecycle.state === "terminal" && run.envelope.parent !== undefined) repositories.dependencies.reconcile(run.envelope.parent.runId, this.dependencies.clock.now().toISOString());
    }
  }

  protected replayRun(
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunMutationOutcome {
    if (result.kind !== "run") throw new Error(`expected a run replay, found ${result.kind}`);
    const existence = this.read(result.runId);
    if (existence.state === "deleted") {
      return { state: "applied-already", tombstone: existence.tombstone, appliedVersion: result.appliedVersion };
    }
    if (existence.state === "absent") {
      throw new Error(`applied run lifecycle command names ${result.runId}, which is absent without a tombstone`);
    }
    if (existence.run.lifecycle.state === "terminal" && existence.run.lifecycle.outcome !== "interrupted") {
      const resultRecord = this.dependencies.database.authority.runResults.get(result.runId);
      if (resultRecord === undefined) throw new Error("terminal-evidence-result-missing");
    }
    return { state: "applied-already", run: existence.run };
  }

}

function parkedNode(traceId: string, spanPath: string) {
  const prefix = `${traceId}/`;
  const parsedNode = NodeIdSchema.safeParse(spanPath.startsWith(prefix) && spanPath.endsWith("/prepare")
    ? spanPath.slice(prefix.length, -"/prepare".length) : undefined);
  if (!parsedNode.success) throw new Error("timeline-parked-write-node-mismatch");
  return parsedNode.data;
}

function lifecycleInstant(run: RunRecord) {
  const { lifecycle } = run;
  return lifecycle.state === "terminal" ? lifecycle.endedAt
    : lifecycle.state === "claimed" ? lifecycle.claimedAt
      : lifecycle.state === "parked-gate" ? lifecycle.parkedAt : run.updatedAt;
}
