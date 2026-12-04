import type { TaskLogger } from "../../../../workflow-kit/task.js";
import { IsoInstantSchema, TraceIdSchema, type TaskId } from "../../../../rules/identity/ids.js";
import { RecordedDataPointSchema, type RecordedDataPoint } from "../../../../rules/workflow/task-provenance.js";
import { redactObservedDataPoints } from "../../../logs/observed-data.js";
import { ExecutorSpanEventSchema, type ExecutorSpanEvent } from "../../../logs/span-emitter.js";
import { isOwnerLost, ownerLostRefusal, rethrowIfOwnerLost } from "../../../runs/lifecycle/run-record-service.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { BoundedTaskRecordBatch } from "../bounded-task.js";
import type { WriteSequencerDependencies } from "./write-sequencer-ports.js";
import { aggregateSecondaryFailure } from "./write-failure.js";

type StepPorts = Pick<WriteSequencerDependencies, "authority" | "clock" | "emitter" | "log">;

export type ProbeRole = "probe" | "reuse-probe";
type TransactionTaskRole = ProbeRole | "prepare" | "commit" | "verify";
type StepOutcome = "done" | "failed" | "cancelled";
type BufferedTaskLog = Readonly<{ level: keyof TaskLogger; message: string; fields?: Readonly<Record<string, string | number | boolean>> }>;

function reportDiagnosticFailure(ports: StepPorts, context: WriteSequencerContext): void {
  try {
    if (context.onDiagnosticDeliveryFailure !== undefined) context.onDiagnosticDeliveryFailure();
    else ports.log.warn("Transaction diagnostic delivery failed.", { nodeId: String(context.node.id) });
  } catch { /* diagnostic health is non-authoritative */ }
}

const bufferTaskLog = (record: (entry: BufferedTaskLog) => void): TaskLogger => ({
  debug(message, fields) { record({ level: "debug", message, ...(fields === undefined ? {} : { fields }) }); },
  info(message, fields) { record({ level: "info", message, ...(fields === undefined ? {} : { fields }) }); },
  warn(message, fields) { record({ level: "warn", message, ...(fields === undefined ? {} : { fields }) }); },
});

function transactionTaskSpanPath(context: WriteSequencerContext, role: TransactionTaskRole): string {
  const base = `${TraceIdSchema.parse(context.run.envelope.traceId)}/${String(context.node.id)}`;
  const generation = context.claim.claimGeneration;
  if (context.node.commit.uses.id === "ucpath/save-emergency-contact" && (role === "probe" || role === "reuse-probe")) {
    // Reserve two probe spans per claim: the initial read and the read of the winning Save.
    const ordinal = BigInt(generation) * 2n - (role === "probe" ? 1n : 0n);
    return `${base}/probe#${String(ordinal)}`;
  }
  return `${base}/${role}#${String(generation)}`;
}

function observedBatchEvent(
  context: WriteSequencerContext,
  role: TransactionTaskRole,
  taskId: TaskId,
  batch: BoundedTaskRecordBatch,
): ExecutorSpanEvent {
  const envelope = context.run.envelope;
  const trace = TraceIdSchema.parse(envelope.traceId);
  const execution = {
    runId: envelope.runId,
    traceId: trace,
    attempt: envelope.attempt,
    workflowId: context.descriptor.id,
    nodeId: String(context.node.id),
    taskId,
  } as const;
  const points: readonly RecordedDataPoint[] = Object.freeze(batch.points.map((point) =>
    RecordedDataPointSchema.parse({ ...point, execution, recordedAt: batch.recordedAt })));
  const spanPath = transactionTaskSpanPath(context, role);
  const redacted = redactObservedDataPoints(taskId, points, { runInput: context.run.input, spanPath });
  return ExecutorSpanEventSchema.parse({
    t: "data.observed",
    ts: batch.recordedAt,
    workflow: context.descriptor.id,
    runId: envelope.runId,
    attempt: envelope.attempt,
    traceId: trace,
    spanPath,
    parentSpanPath: trace,
    nodeId: String(context.node.id),
    taskId,
    observedAt: batch.recordedAt,
    points: redacted,
  });
}

function recordTaskSpan(
  ports: StepPorts,
  context: WriteSequencerContext,
  role: TransactionTaskRole,
  outcome?: StepOutcome,
): ExecutorSpanEvent {
  const envelope = context.run.envelope;
  const trace = TraceIdSchema.parse(envelope.traceId);
  const spanPath = transactionTaskSpanPath(context, role);
  const at = IsoInstantSchema.parse(ports.clock.now().toISOString());
  const identity = { attempt: envelope.attempt, execution: spanPath, at };
  try {
    ports.authority.authority.runStateFacts.step(envelope.runId, context.claim, outcome === undefined
      ? { kind: "step-started", ...identity, name: role }
      : { kind: "step-finished", ...identity, outcome, notRunReason: null });
  } catch (error) { throw ownerLostRefusal(error); }
  return ExecutorSpanEventSchema.parse({
    t: outcome === undefined ? "span.started" : "span.ended",
    kind: "task",
    ts: at,
    workflow: context.descriptor.id,
    runId: envelope.runId,
    attempt: envelope.attempt,
    traceId: trace,
    spanPath,
    parentSpanPath: trace,
    ...(outcome === undefined ? { name: role } : { outcome }),
  });
}

function startTaskStep(ports: StepPorts, context: WriteSequencerContext, role: TransactionTaskRole) {
  const start = recordTaskSpan(ports, context, role);
  let reportStartDeliveryFailure: (() => void) | undefined;
  try { ports.emitter.emit(start); }
  catch { reportStartDeliveryFailure = () => reportDiagnosticFailure(ports, context); }
  return (outcome: StepOutcome) => {
    const end = recordTaskSpan(ports, context, role, outcome);
    reportStartDeliveryFailure?.();
    return end;
  };
}

function bufferTaskStep(ports: StepPorts, context: WriteSequencerContext, role: TransactionTaskRole) {
  const recordFinish = startTaskStep(ports, context, role);
  const deliveries: (() => void)[] = [];
  const log = bufferTaskLog(entry => deliveries.push(() => ports.log[entry.level](entry.message, entry.fields)));
  const observe = (taskId: TaskId, batch: BoundedTaskRecordBatch) => {
    const event = observedBatchEvent(context, role, taskId, batch);
    deliveries.push(() => ports.emitter.emit(event));
  };
  const finish = (outcome: StepOutcome) => {
    const end = recordFinish(outcome);
    for (const deliver of deliveries) {
      try { deliver(); } catch { reportDiagnosticFailure(ports, context); }
    }
    try { ports.emitter.emit(end); }
    catch { reportDiagnosticFailure(ports, context); }
  };
  return { log, observe, finish };
}

/** Emit the failed (or, before the fence under a pending pause or stop, cancelled) terminal beat without replacing the task's primary failure. */
function preserveTaskFailure(
  ports: StepPorts,
  context: WriteSequencerContext,
  role: TransactionTaskRole,
  failure: Readonly<{ error: unknown; finish: (outcome: StepOutcome) => void }>,
): unknown {
  const { error: taskFailure, finish } = failure;
  rethrowIfOwnerLost(taskFailure);
  try {
    const current = role === "verify" ? undefined : ports.authority.authority.runs.get(context.run.envelope.runId);
    const interrupted = current !== undefined
      && (context.signal.aborted || current.pause?.state === "requested" || current.cancelRequested === true);
    finish(interrupted ? "cancelled" : "failed");
    return taskFailure;
  } catch (spanFailure) {
    // The closing fact's owner check saw the claim lost: that refusal passes on unchanged.
    if (isOwnerLost(spanFailure)) return spanFailure;
    return aggregateSecondaryFailure(
      taskFailure,
      spanFailure,
      `${role} task and failed-span emission both failed`,
    );
  }
}

function bufferCommitDiagnostics(ports: StepPorts, context: WriteSequencerContext, taskId: TaskId) {
  const observations: BoundedTaskRecordBatch[] = [];
  const logs: BufferedTaskLog[] = [];
  return {
    log: bufferTaskLog(entry => logs.push(entry)),
    observe: (batch: BoundedTaskRecordBatch) => observations.push(batch),
    async captureAndDeliver(captureAfterSubmit: () => Promise<void>, deferredFenceEvent: ExecutorSpanEvent) {
      let captureFailure: Readonly<{ error: unknown }> | undefined;
      try { await captureAfterSubmit(); }
      catch (error) { captureFailure = { error }; reportDiagnosticFailure(ports, context); }
      let emissionFailure: Readonly<{ error: unknown }> | undefined;
      try {
        // Flush fallible observations only after commit callback settlement so recording cannot strand a fenced-but-unclicked write.
        for (const entry of logs) ports.log[entry.level](entry.message, entry.fields);
        ports.emitter.emit(deferredFenceEvent);
        for (const batch of observations) ports.emitter.emit(observedBatchEvent(context, "commit", taskId, batch));
      } catch (error) {
        emissionFailure = { error };
      }
      return { captureFailure, emissionFailure };
    },
  };
}

export function createTransactionTaskSteps(ports: StepPorts) {
  return {
    transactionTaskSpanPath,
    reportDiagnosticFailure: (context: WriteSequencerContext) => reportDiagnosticFailure(ports, context),
    startTaskStep: (context: WriteSequencerContext, role: TransactionTaskRole) => startTaskStep(ports, context, role),
    bufferTaskStep: (context: WriteSequencerContext, role: TransactionTaskRole) => bufferTaskStep(ports, context, role),
    bufferCommitDiagnostics: (context: WriteSequencerContext, taskId: TaskId) => bufferCommitDiagnostics(ports, context, taskId),
    preserveTaskFailure: (context: WriteSequencerContext, role: TransactionTaskRole, error: unknown, finish: (outcome: StepOutcome) => void) =>
      preserveTaskFailure(ports, context, role, { error, finish }),
  };
}
