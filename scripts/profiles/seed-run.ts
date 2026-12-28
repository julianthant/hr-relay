import { demoPersonName } from "../seeds/everyday-runs.js";
import type { z } from "zod";
import { runSpanPath, taskSpanPath } from "../../src/backend/logs/span-emitter.js";
import { runQueuedSpanEvent } from "../../src/backend/runs/commands/run-queued-span.js";
import { SpanEventWireSchema } from "../../src/models/events/span-wire.js";
import { RunRecordSchema, type RunLifecycle, type RunRecord } from "../../src/models/run/record.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../src/rules/write-safety/write-safety.js";
import { FailureRecordSchema } from "../../src/models/trust/failure.js";
import { deriveStableUuid, deriveTraceId } from "../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID, NodeIdSchema } from "../../src/rules/identity/ids.js";
import { capturedInstantClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { JsonValueSchema } from "../../src/rules/validation/canonical-json.js";
import { projectRunTimeline } from "../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";
import { browserSystem, seedSettlements, seedWaitGate } from "./seed-walk.js";

export const seedStates = ["succeeded", "failed", "waiting", "paused", "cancelled", "needs-review"] as const;
type SeedState = typeof seedStates[number];
export const liveStates = ["queued", "running", "cancelling", "needs-duo", ...seedStates] as const;
type LiveState = typeof liveStates[number];
export type SeedSlot = Readonly<{ workflow: AnyWorkflowDescriptor; state: SeedState; day: string }>
  | Readonly<{ workflow: AnyWorkflowDescriptor; state: LiveState; day: string; live: Readonly<{ order: number; workerId?: string; sessionId?: string }> }>;

export const seedNamespace = "relay-copy-seed";
export const seedDigest = sha256Hex(seedNamespace);

const parkedTaskId = "ucpath/create-termination";

function seedParkedWrite({ run, nodeId, parked, id, at }: Readonly<{ run: RunRecord; nodeId: string; at: string;
  parked: Readonly<{ writeIntentId: string; code: "unknown"; message: string }>; id: (kind: string) => string }>) {
  const { runId, itemId, workflow, traceId, attempt: runAttempt } = run.envelope;
  const subject = { kind: "person", identifierKind: "eid", bindingDigest: seedDigest, displaySuffix: "SYNTHETIC" } as const;
  const bindingProof = { kind: "subject-match", version: 1, proofId: id("proof"), runId, attempt: runAttempt, leaseId: id("lease"), taskId: parkedTaskId,
    observationId: "ucpath.termination.subject", pageStateId: "ucpath.termination-ready", expected: subject, observed: subject, match: "match",
    observedAt: at, afterPrepareSpanPath: `${traceId}/${nodeId}/prepare` } as const;
  const bound = { writeIntentId: parked.writeIntentId, generation: 1, runId, runAttempt, bindingProof,
    bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), fencedAt: at };
  const authorityReason = { version: 1, code: "inline-recovery-unknown", evidence: { kind: "probe", digest: seedDigest } } as const;
  const idempotencyKey = `${seedNamespace}|SYNTHETIC|${runId}`;
  const intent = WriteIntentRecordSchema.parse({ ...bound, workflowId: workflow, itemId, taskId: parkedTaskId, system: "ucpath", idempotencyKey,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", idempotencyKey), currentAttemptId: id("write-attempt"), version: 1,
    createdAt: at, updatedAt: at, status: "parked", parkedCode: parked.code, message: parked.message, authorityReason });
  const attempt = WriteAttemptRecordSchema.parse({ ...bound, writeAttemptId: id("write-attempt"), leaseId: bindingProof.leaseId,
    outcome: { state: "parked", code: parked.code, message: parked.message, authorityReason }, recordedAt: at });
  return { intent, attempt, nodeId: NodeIdSchema.parse(nodeId) };
}

type SeedOptions = Readonly<{ profileId: string; now: Date; buildId: string; input: RunRecord["input"]; todayStart: number;
  itemId?: string; attempt?: number }>;

function seedContext(slot: SeedSlot, { profileId, now, todayStart, input, attempt = 1 }: SeedOptions) {
  const { workflow, day, state } = slot;
  const live = "live" in slot ? slot.live : undefined;
  const key = `${profileId}/${workflow.id}/${day}/${live === undefined ? "" : live.sessionId === undefined ? "live/" : "batch/"}${state}`;
  const id = (kind: string) => deriveStableUuid(seedNamespace, `${kind}/${key}`);
  const hash = sha256Hex(key);
  const spacingMs = Math.min(240_000, Math.floor((now.getTime() - todayStart) / (liveStates.length + 3)));
  const sampledMs = 35_000 + Number.parseInt(hash.slice(0, 4), 16) * 5;
  const timeMs = live === undefined ? Date.parse(`${day}T19:00:00.000Z`) + Number.parseInt(hash.slice(8, 12), 16) % 3_600_000
    : now.getTime() - (live.order + 2) * spacingMs;
  const durationMs = live === undefined ? sampledMs : Math.min(sampledMs, (live.order + 1) * spacingMs);
  const enqueuedAt = new Date(timeMs).toISOString();
  const settledAt = new Date(timeMs + durationMs).toISOString();
  const claimedAt = new Date(timeMs + Math.min(1000, spacingMs)).toISOString();
  const runId = id("run");
  const traceId = deriveTraceId(workflow.code, runId, capturedInstantClock(enqueuedAt));
  return { workflow, state, live, id, hash, runId, traceId, enqueuedAt, claimedAt, settledAt, now, input, attempt };
}

function seedSteps(context: ReturnType<typeof seedContext>) {
  const { workflow, live, state, hash, input } = context;
  const runtimeNodes = descriptorRuntimeNodes(workflow);
  const writeNode = live === undefined || state !== "needs-review" ? undefined
    : runtimeNodes.find(node => node.kind === "transaction" && node.commit.uses.id === parkedTaskId);
  const settlements = seedSettlements(workflow, { input: JsonValueSchema.parse(input.parsed.value), dryRun: writeNode === undefined, waiting: state === "waiting" });
  const timelineNodes = projectRunTimeline(workflow).flatMap(category => category.nodes);
  const spanless = new Set<string>(runtimeNodes.filter(node => node.kind === "gate" || node.kind === "child-run").map(node => node.id));
  const tasks = new Set<string>(runtimeNodes.filter(node => node.kind === "task" && settlements.get(node.id) === "run").map(node => node.id));
  const candidates = timelineNodes.filter(node => !spanless.has(node.id));
  const position = Math.max(Math.min(1, candidates.length - 1),
    live?.workerId !== undefined ? Math.floor(candidates.length / 2) : Number.parseInt(hash.slice(4, 8), 16) % candidates.length);
  const step = writeNode !== undefined ? timelineNodes.find(node => node.id === writeNode.id)
    : state === "needs-duo" ? candidates.find(node => tasks.has(node.id) && browserSystem(workflow, node.id) !== undefined)
    : candidates.slice(0, position + 1).findLast(node => tasks.has(node.id)) ?? candidates.find(node => tasks.has(node.id));
  if (step === undefined || settlements.get(step.id) !== "run") throw new Error(`seed-copy-step-missing: ${workflow.id}/${state}`);
  const title = demoPersonName(state === "needs-review" && writeNode === undefined ? "interrupted" : state);
  return { ...context, title, writeNode, step, timelineNodes, settlements, gate: state === "waiting" ? waitGate(workflow, runtimeNodes) : undefined };
}

function waitGate(workflow: AnyWorkflowDescriptor, nodes: ReturnType<typeof descriptorRuntimeNodes>) {
  const gateId = seedWaitGate(workflow.id);
  const index = nodes.findIndex(node => node.id === gateId);
  if (gateId === undefined || index < 0) throw new Error(`seed-copy-wait-gate-missing: ${workflow.id}`);
  return { id: gateId, resumeAt: nodes[index + 1]?.id ?? gateId };
}

type SeedSteps = ReturnType<typeof seedSteps>;

function seedStatus(context: SeedSteps) {
  const { workflow, state, id, step, runId, traceId, settledAt, live, now, claimedAt, attempt } = context;
  const claim = { workerId: seedNamespace, claimGeneration: 1 };
  const completionFields = { schemaVersion: 1, expectedVersion: 2, claim, authorizedAt: settledAt } as const;
  const failure = state !== "failed" ? undefined : FailureRecordSchema.parse({
    failureId: id("failure"), fingerprint: sha256Hex(`${seedNamespace}/${workflow.id}/${step.id}`),
    runId, traceId, attempt, workflowId: workflow.id, nodeId: step.id,
    code: "RUN_INTERRUPTED_BY_CRASH", summary: "Synthetic example failure", transient: false, writeState: "not-attempted",
    causeChain: [{ code: "RUN_INTERRUPTED_BY_CRASH", summary: "Synthetic example failure", role: "primary", transient: false }],
    remediation: [{ kind: "no-safe-action", message: "This run is synthetic history." }], occurredAt: settledAt,
  });
  const claimed = live?.workerId === undefined ? undefined : { workerId: live.workerId, claimedAt, heartbeatAt: now.toISOString() };
  const parked = { writeIntentId: id("write-intent"), code: "unknown", message: "Synthetic example: the save could not be confirmed." } as const;
  return { ...context, claim, completionFields, failure, claimed, parked };
}

type SeedStatus = ReturnType<typeof seedStatus>;

function seedLifecycle(status: SeedStatus) {
  const { writeNode, parked, settledAt, claimed, step, state, gate, failure } = status;
  const outcome = { succeeded: "done", failed: "failed", cancelled: "cancelled", "needs-review": "interrupted" } as const;
  const lifecycle: z.input<typeof RunRecordSchema>["lifecycle"] = writeNode !== undefined
    ? { state: "parked-write", writeIntentId: parked.writeIntentId, intentGeneration: 1, parkedAt: settledAt, code: parked.code, message: parked.message }
    : claimed !== undefined
    ? { state: "running", ...claimed, currentNodeId: step.id }
    : state === "queued" ? { state: "queued" }
    : gate !== undefined ? { state: "parked-gate", gateId: gate.id, resumeAt: gate.resumeAt, parkedAt: settledAt }
    : state === "paused" ? { state: "queued" }
    : state === "running" || state === "cancelling" || state === "needs-duo" || state === "waiting" ? (() => { throw new Error(`seed-copy-owner-missing: ${state}`); })()
    : { state: "terminal", outcome: outcome[state] satisfies Extract<RunLifecycle, { state: "terminal" }>["outcome"], endedAt: settledAt,
      ...(failure === undefined ? {} : { failureId: failure.failureId, errorSummary: failure.summary }) };
  return lifecycle;
}

function seedRecord(status: SeedStatus, { buildId, input, itemId }: SeedOptions) {
  const { runId, workflow, id, traceId, writeNode, enqueuedAt, state, title, live, claimed, settledAt, completionFields, failure, attempt } = status;
  const lifecycle = seedLifecycle(status);
  const run = RunRecordSchema.parse({
    envelope: { runId, workflow: workflow.id, itemId: itemId ?? id("item"), traceId, descriptorVersion: workflow.version,
      contractFingerprint: workflow.contractFingerprint, buildId, configFingerprint: seedDigest,
      configSnapshotId: id("config"), resolvedInstance: {}, shape: "single", priority: "interactive", dryRun: writeNode === undefined, attempt, enqueuedAt },
    input,
    lifecycle, claimGeneration: state === "queued" ? 0 : 1, displayName: title,
    ...(live?.sessionId === undefined ? {} : { sessionId: live.sessionId }),
    ...(state === "cancelling" ? { cancelRequested: true } : {}),
    ...(state === "paused" ? { pause: { state: "paused", origin: "operator", commandId: id("pause"), requestedAt: settledAt, pausedAt: settledAt } } : {}),
    ...(state === "succeeded" ? { completion: { ...completionFields, kind: "done", resultDigest: seedDigest } } : {}),
    ...(failure === undefined ? {} : { completion: { ...completionFields, kind: "failed", failureId: failure.failureId } }),
    version: 3, createdAt: enqueuedAt, updatedAt: claimed?.heartbeatAt ?? (state === "queued" ? enqueuedAt : settledAt),
  });
  return run;
}

function reachedSteps({ state, step, gate, timelineNodes }: SeedStatus) {
  if (state === "succeeded") return timelineNodes;
  const stop = timelineNodes.findIndex(node => node.id === (gate?.id ?? step.id));
  if (stop < 0) throw new Error(`seed-copy-stop-missing: ${state}`);
  return timelineNodes.slice(0, gate !== undefined || state === "paused" ? stop : stop + 1);
}

function seedEvents(status: SeedStatus, run: RunRecord) {
  const { workflow, runId, traceId, title, claimed, enqueuedAt, claim, settledAt, now, failure, gate } = status;
  const spanPath = runSpanPath(run.envelope.traceId);
  const common = { workflow: workflow.id, runId, traceId, attempt: run.envelope.attempt, pid: 1 };
  const events: Record<string, unknown>[] = [{ ...runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title }), pid: 1 }];
  if (run.claimGeneration > 0) {
    const startedMs = Date.parse(claimed?.claimedAt ?? enqueuedAt);
    events.push({ ...common, t: "run.claimed", workerId: claimed?.workerId ?? claim.workerId, claimGeneration: 1, ts: new Date(startedMs).toISOString(), spanPath });
    const reached = reachedSteps(status);
    const timed = reached.filter(node => status.settlements.get(node.id) === "run").length;
    const stepMs = timed === 0 ? 0 : (Date.parse(claimed === undefined ? settledAt : now.toISOString()) - startedMs) / timed;
    const outcome = run.lifecycle.state === "terminal" ? run.lifecycle.outcome : undefined;
    appendTaskEvents(status, { common, spanPath, startedMs, stepMs, outcome, reached }, events);
  }
  if (gate !== undefined) {
    events.push({ ...common, t: "gate.opened", ts: settledAt, spanPath, gate: gate.id });
  }
  if (run.lifecycle.state === "terminal") {
    const failureRef = failure === undefined ? {} : { failureId: failure.failureId };
    events.push({ ...common, ...failureRef, t: "span.ended", kind: "run", ts: settledAt, spanPath, outcome: run.lifecycle.outcome });
  }
  return events;
}

function unrunEnd(settlement: string | undefined) {
  if (settlement === "join") return { outcome: "done" };
  return { outcome: "skipped", notRunReason: settlement === "unselected" ? "branch-not-selected" : "condition-false" };
}

function appendTaskEvents(status: SeedStatus, timing: {
  common: Record<string, unknown>; spanPath: string; startedMs: number; stepMs: number; outcome: string | undefined; reached: SeedSteps["timelineNodes"];
}, events: Record<string, unknown>[]) {
  const { traceId, settlements, claimed, writeNode, failure, id } = status;
  const { common, spanPath, startedMs, stepMs, outcome, reached } = timing;
  let position = 0;
  for (const node of reached) {
    const settlement = settlements.get(node.id);
    if (settlement === "omit") continue;
    const path = settlement === "join" || settlement === "empty-join"
      ? `${traceId}/${node.id}#join-${id(`join/${node.id}`)}` : taskSpanPath(traceId, NodeIdSchema.parse(node.id), 1, 1);
    const task = { ...common, kind: "task", parentSpanPath: spanPath, spanPath: path };
    const at = startedMs + position * stepMs;
    const ts = new Date(at).toISOString();
    if (settlement === "preview") {
      events.push({ ...common, t: "transaction.previewed", ts, spanPath, node: node.id, subject: "match", externalCommit: "none" });
      continue;
    }
    events.push({ ...task, t: "span.started", ts, name: node.label });
    if (settlement !== "run") {
      events.push({ ...task, t: "span.ended", ts, ...unrunEnd(settlement) });
      continue;
    }
    position++;
    const last = node === reached.at(-1);
    if (last && (claimed !== undefined || writeNode !== undefined)) continue;
    events.push({ ...task, ...(last && failure !== undefined ? { failureId: failure.failureId } : {}), t: "span.ended",
      ts: new Date(at + stepMs).toISOString(), outcome: last && outcome !== undefined ? outcome : "done" });
  }
}

export function seedRun(slot: SeedSlot, options: SeedOptions) {
  const status = seedStatus(seedSteps(seedContext(slot, options)));
  const { writeNode, parked, id, settledAt, failure } = status;
  const run = seedRecord(status, options);
  const events = seedEvents(status, run);
  const write = writeNode === undefined ? undefined : seedParkedWrite({ run, nodeId: writeNode.id, parked, id, at: settledAt });
  return { ...slot, run, failure, write, events: events.map(event => SpanEventWireSchema.parse(event)) };
}
