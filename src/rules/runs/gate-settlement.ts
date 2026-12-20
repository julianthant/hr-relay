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

function resumeCommandId(resolver: GateResolver, runId: RunId, gateId: GateId, expectedVersion: number) {
  return "source" in resolver
    ? lifecycleCommandId("source-gate", {
      sourceKind: resolver.source.kind, sourceId: resolver.source.sourceId, eventId: resolver.source.eventId,
      runId, gateId, expectedVersion,
    })
    : lifecycleCommandId("operator-gate", resolver.commandId);
}

function resolutionSpan(run: RunRecord, gate: GateResultRecord, pid: number) {
  const { runId, workflow, attempt, traceId } = run.envelope;
  return {
    t: "gate.resolved", ts: gate.resolvedAt, pid, workflow, runId, attempt,
    traceId, spanPath: traceId, gate: gate.gateId, resolutionKey: "resolved",
    resultHash: sha256Hex(`hrauto:gate-resolved-span:v1\0${canonicalJsonStringify(gate.result)}`),
  } as const;
}

export function matchesSourceSettlement(timeline: Pick<TimelineRepository, "get">, run: RunRecord, gate: SourceGateResultRecord) {
  const { runId, gateId, expectedVersion, resolvedAt } = gate;
  const commandId = resumeCommandId(gate, runId, gateId, expectedVersion);
  const eventId = lifecycleCommandId("timeline-gate-resolved", commandId);
  const record = timeline.get(eventId, runId);
  if (record?.source.kind !== "native" || record.eventId !== eventId || record.workflow !== run.envelope.workflow
    || record.scope.kind !== "run" || record.scope.runId !== runId || record.occurredAt !== resolvedAt || record.recordedAt !== resolvedAt
    || record.payload.kind !== "span" || record.payload.event.t !== "gate.resolved") return false;
  const { event } = record.payload;
  return canonicalJsonStringify(event) === canonicalJsonStringify(resolutionSpan(run, gate, event.pid));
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
  const commandId = resumeCommandId(resolver, runId, gateId, expectedVersion);
  const publication = ports.timelineEvents.append({
    schemaVersion: 1,
    eventId: lifecycleCommandId("timeline-gate-resolved", "source" in resolver ? commandId : resolver.commandId),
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
  const resumed = ports.resume({ commandId, runId, expectedVersion, lifecycle: { state: "queued" } });
  if (resumed.envelope.runId !== runId || resumed.envelope.attempt !== attempt
    || resumed.version !== expectedVersion + 1 || resumed.lifecycle.state !== "queued") {
    throw new Error(`gate settlement did not requeue run ${runId} from gate ${gateId} at version ${expectedVersion}`);
  }
  return resumed;
}
