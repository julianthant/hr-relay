import type { CommandAuditRecord } from "../commands/commands.js";
import type { TimelineRepository } from "../../models/events/timeline.js";
import type { RunRecord } from "../../models/run/record.js";
import type { SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint, type GateResultRecord, type OperatorGateResultRecord,
  type SourceGateResultRecord } from "../../models/workflow/gates.js";
import { lifecycleCommandId } from "../commands/lifecycle-command-id.js";
import { IsoInstantSchema, NodeIdSchema, type CommandId, type GateId, type RunId } from "../identity/ids.js";
import { localDatePart } from "../time/clock.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { sha256Hex } from "../validation/sha256.js";

export function checkGatePark(run: RunRecord, target: Readonly<{ gateId: GateId; expectedVersion: number }>) {
  if (run.version !== target.expectedVersion) return { state: "stale-version", currentVersion: run.version } as const;
  if (run.lifecycle.state !== "parked-gate") return { state: "not-parked", lifecycleState: run.lifecycle.state } as const;
  if (run.lifecycle.gateId !== target.gateId) return { state: "wrong-gate", gateId: run.lifecycle.gateId } as const;
  return { state: "parked", run, lifecycle: run.lifecycle } as const;
}

type GatePark = Extract<ReturnType<typeof checkGatePark>, { state: "parked" }>;
type GateResolver = Pick<OperatorGateResultRecord, "commandId" | "resolvedBy"> | Pick<SourceGateResultRecord, "source">;

interface GateSettlementPorts {
  readonly gateResults: Readonly<{ insert(record: GateResultRecord): { state: "inserted" | "existing" } }>;
  readonly timelineEvents: Pick<TimelineRepository, "append">;
  resume(request: Readonly<{ commandId: CommandId; runId: RunId; expectedVersion: number; lifecycle: { state: "queued" } }>): RunRecord;
}

function gateSettlement(gate: GateResultRecord) {
  const { runId, gateId, expectedVersion } = gate;
  const commandId = "source" in gate
    ? lifecycleCommandId("source-gate", {
      sourceKind: gate.source.kind, sourceId: gate.source.sourceId, eventId: gate.source.eventId,
      runId, gateId, expectedVersion,
    })
    : lifecycleCommandId("operator-gate", gate.commandId);
  const eventId = lifecycleCommandId("timeline-gate-resolved", "source" in gate ? commandId : gate.commandId);
  return { eventId, resume: { commandId, runId, expectedVersion, lifecycle: { state: "queued" } } } as const;
}

function resolutionSpan(run: RunRecord, gate: GateResultRecord, pid: number) {
  const { runId, workflow, attempt, traceId } = run.envelope;
  return {
    t: "gate.resolved", ts: gate.resolvedAt, pid, workflow, runId, attempt,
    traceId, spanPath: traceId, gate: gate.gateId, resolutionKey: "resolved",
    resultHash: sha256Hex(`hrauto:gate-resolved-span:v1\0${canonicalJsonStringify(gate.result)}`),
  } as const;
}

export function matchesGateTransition(gate: GateResultRecord, audit: CommandAuditRecord | undefined) {
  if (!("commandId" in gate) || audit?.result.state !== "applied" || audit.completedAt !== gate.resolvedAt
    || audit.request.commandId !== gate.commandId || audit.result.commandId !== gate.commandId) return false;
  const target = { family: "gate", runId: gate.runId, gateId: gate.gateId };
  const changes = [{ target, before: gate.expectedVersion, after: gate.expectedVersion + 1 }];
  const targets = audit.result.affectedTargets;
  return canonicalJsonStringify(audit.versionChanges) === canonicalJsonStringify(changes)
    && targets.length === 2 && targets.some(item => canonicalJsonStringify(item) === canonicalJsonStringify(target))
    && targets.some(item => item.family === "run" && item.runId === gate.runId);
}

export function settledGateResume(timeline: Pick<TimelineRepository, "get">, run: RunRecord, gate: GateResultRecord) {
  const { runId, resolvedAt } = gate;
  const { eventId, resume } = gateSettlement(gate);
  const record = timeline.get(eventId, runId);
  if (record?.source.kind !== "native" || record.eventId !== eventId || record.workflow !== run.envelope.workflow
    || record.scope.kind !== "run" || record.scope.runId !== runId || record.occurredAt !== resolvedAt || record.recordedAt !== resolvedAt
    || record.payload.kind !== "span" || record.payload.event.t !== "gate.resolved") return;
  const { event } = record.payload;
  if (canonicalJsonStringify(event) === canonicalJsonStringify(resolutionSpan(run, gate, event.pid))) return resume;
}

export function settleGate(
  { run, lifecycle: { gateId } }: GatePark,
  resolution: Readonly<{ resolver: GateResolver; result: SchemaBoundCanonicalValue; now: string; pid: number }>,
  ports: GateSettlementPorts,
): RunRecord {
  const { runId, workflow, attempt } = run.envelope;
  const { resolver, result, pid } = resolution;
  const now = IsoInstantSchema.parse(resolution.now);
  const expectedVersion = run.version;
  const record: GateResultRecord = {
    ...resolver,
    runId,
    nodeId: NodeIdSchema.parse(gateId),
    gateId,
    expectedVersion,
    resolvedAt: now,
    checkpointFingerprint: deriveGateResultCheckpointFingerprint(result),
    result,
  };
  const inserted = ports.gateResults.insert(record);
  if (inserted.state !== "inserted") {
    throw new Error(`gate ${gateId} on run ${runId} already holds a stored result while the run is still parked`);
  }
  const { eventId, resume } = gateSettlement(record);
  const publication = ports.timelineEvents.append({
    schemaVersion: 1,
    eventId,
    workflow,
    scope: { kind: "run", runId },
    occurredAt: now,
    recordedAt: now,
    retentionDate: localDatePart(new Date(now)),
    source: { kind: "native" },
    payload: { kind: "span", event: resolutionSpan(run, record, pid) },
  });
  if (publication.state !== "inserted") {
    throw new Error(`gate ${gateId} on run ${runId} already holds a resolution event while the run is still parked`);
  }
  const resumed = ports.resume(resume);
  if (resumed.envelope.runId !== runId || resumed.envelope.attempt !== attempt
    || resumed.version !== expectedVersion + 1 || resumed.lifecycle.state !== "queued") {
    throw new Error(`gate settlement did not requeue run ${runId} from gate ${gateId} at version ${expectedVersion}`);
  }
  return resumed;
}
