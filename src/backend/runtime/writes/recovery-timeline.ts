import { cancelledRunDigest } from "../../storage/sqlite/cancelled-save.js";
import { randomUUID } from "node:crypto";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { RecoveryActivitySchema, recoveryActivitySpanPath } from "../../../models/run/recovery-activity.js";
import type { RunRecord } from "../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { localDatePart } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { drainBrowserActionNotes } from "../../logs/browser-action-drain.js";
import { createNoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { BrowserAction } from "../../systems/browser-shared/action-notes.js";
import type { RunConfigFingerprintBinding } from "../workers/worker-sessions.js";
import type { ProbeReadDeps } from "./idempotency-probe.js";
import type { TransactionSessionHost } from "./write-sequencer.js";
import type { TransactionRuntimeNode } from "./write-resolution-binding.js";

export class RecoveryActivityError extends WorkerControlRefusal {
  readonly code = "WRITE_RECOVERY_ACTIVITY_UNAVAILABLE";
  constructor(cause: unknown) {
    super(ERROR_CATALOG.WRITE_RECOVERY_ACTIVITY_UNAVAILABLE.text, { cause });
  }
}

export type RecoveryReadInput = Readonly<{
  answer?: NonNullable<import("../../../models/run/recovery-activity.js").RecoveryActivity["cancelledSave"]>;
  operation: "diagnostic-recovery" | "parked-write-check";
  repositories: AuthorityRepositories;
  run: RunRecord;
  intent: Exclude<WriteIntentRecord, { status: "observed-present" }>;
  descriptor: AnyWorkflowDescriptor;
  node: TransactionRuntimeNode;
  commitInput: unknown;
  signal: AbortSignal;
  probe: ProbeReadDeps;
  sessions: Pick<TransactionSessionHost, "withDriver" | "closeAll"> & RunConfigFingerprintBinding;
  configureRun?: () => Readonly<{ taskDeadlineMs: number }>;
}>;

function startActivity(input: RecoveryReadInput) {
  input.signal.throwIfAborted();
  const { run, intent, probe, repositories } = input;
  const instance = run.envelope.resolvedInstance[intent.system];
  if (instance === undefined) throw new RecoveryActivityError(new Error("recovery-instance-unavailable"));
  const runVersion = run.version;
  const activity = RecoveryActivitySchema.parse({
    activityId: input.answer === undefined ? randomUUID() : deriveStableUuid("cancelled-save-read", input.answer.commandId),
    ...(input.answer === undefined ? {} : { cancelledSave: input.answer }),
    operation: input.operation,
    runId: run.envelope.runId, workflow: run.envelope.workflow, attempt: run.envelope.attempt,
    traceId: run.envelope.traceId, nodeId: input.node.id, writeIntentId: intent.writeIntentId,
    generation: intent.generation, writeAttemptId: intent.currentAttemptId, openedAt: probe.clock.now().toISOString()
  });
  const started = {
    schemaVersion: 1 as const, eventId: activity.activityId, workflow: activity.workflow,
    scope: { kind: "run" as const, runId: activity.runId }, occurredAt: activity.openedAt,
    recordedAt: activity.openedAt, retentionDate: localDatePart(new Date(activity.openedAt)),
    payload: { kind: "recovery-activity-started" as const, ...activity }, source: { kind: "native" as const }
  };
  try {
    if (repositories.timelineEvents.append(started).state !== "inserted") throw new Error("recovery-activity-already-opened");
  } catch (error) { throw new RecoveryActivityError(error); }
  return { started, activity, runVersion, instance };
}

export function openActivity(input: RecoveryReadInput) {
  const opened = startActivity(input);
  const { started, activity, instance } = opened;
  const { run, repositories, probe } = input;
  let active = true;
  let noteFailure: RecoveryActivityError | undefined;
  const endId = deriveStableUuid("recovery-activity-ended", activity.activityId);
  const assertOpen = () => requireOpen(input, opened, active, endId);
  const notes = createNoteTimelineWriter({
    repository: repositories.timelineEvents, clock: probe.clock,
    recoveryActivity: { activity, assertOpen }
  });
  const address = {
    runId: activity.runId, attempt: activity.attempt, traceId: activity.traceId,
    spanPath: recoveryActivitySpanPath(activity)
  };
  const emit = (action: BrowserAction): void => {
    try { notes.emitRunAction({ workflow: activity.workflow, address, action }, run); }
    catch (error) { noteFailure = new RecoveryActivityError(error); throw noteFailure; }
  };
  const acceptedActions: BrowserAction[] = [];
  function drain() {
    drainBrowserActionNotes({
      actions: acceptedActions,
      emitAction: emit, warn: () => probe.log.warn("Recovery action note could not be recorded")
    });
    if (noteFailure !== undefined) throw noteFailure;
  }
  function accept(action: BrowserAction) {
    try { assertOpen(); }
    catch (error) { noteFailure = new RecoveryActivityError(error); throw noteFailure; }
    acceptedActions.push(action);
  }
  function closeActivity() {
    active = false;
    let endFailure: unknown;
    try {
      const endedAt = probe.clock.now().toISOString();
      repositories.timelineEvents.append({
        ...started, eventId: endId, occurredAt: endedAt, recordedAt: endedAt,
        retentionDate: localDatePart(new Date(endedAt)), payload: { kind: "recovery-activity-ended", ...activity, endedAt }
      });
    } catch (error) {
      endFailure = error;
    }
    return { noteFailure, endFailure };
  }

  return { activity, instance, drain, accept, close: closeActivity };
}

function requireOpen({ repositories, run }: RecoveryReadInput, { started, activity, runVersion }: ReturnType<typeof startActivity>,
  active: boolean, endId: ReturnType<typeof deriveStableUuid>) {
  const saved = repositories.timelineEvents.get(activity.activityId);
  const current = repositories.runs.get(activity.runId);
  const currentIntent = repositories.writeIntents.get(activity.writeIntentId);
  if (!active || saved?.payload.kind !== "recovery-activity-started"
    || canonicalJsonStringify(saved.payload) !== canonicalJsonStringify(started.payload)
    || repositories.timelineEvents.get(endId) !== undefined) throw new Error("recovery-activity-not-open");
  if (current === undefined || (activity.cancelledSave === undefined ? current.version !== runVersion : cancelledRunDigest(current) !== cancelledRunDigest(run))
    || current.envelope.attempt !== activity.attempt || current.envelope.traceId !== activity.traceId
    || currentIntent === undefined || currentIntent.status === "observed-present"
    || currentIntent.currentAttemptId !== activity.writeAttemptId || currentIntent.generation !== activity.generation) {
    throw new Error("recovery-activity-not-open");
  }
}
