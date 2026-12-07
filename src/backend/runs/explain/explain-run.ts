import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { PublicTransactionKeyDigestSchema, publicTransactionKeyDigest, hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";

import { z } from "zod";
import { TimelineEventRecordSchema, timelineCheckpointReference, type TimelineCheckpointReferenceSchema } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { TimelineCategoryKeySchema } from "../../../models/workflow/presentation.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { DryRunWriteSafetyCountsSchema } from "../../../models/trust/dry-run-scenario.js";
import { serveRunProjection } from "../projections/served-run-projection.js";
import { projectReceiptForOperator } from "../../../models/trust/evidence.js";
import {
  projectFailureForOperator,
  failureCauseNames,
  SignInRefusalSchema,
  type FailureRecord,
} from "../../../models/trust/failure.js";
import type { RunRecord } from "../../../models/run/record.js";
import { pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RemediationActionSchema } from "../../../models/trust/failure.js";

/* ── the view ────────────────────────────────────────────────────────────── */

const AbsenceSchema = z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) });

function present<Value extends z.ZodType>(value: Value) {
  return z.discriminatedUnion("state", [
    AbsenceSchema,
    z.strictObject({ state: z.literal("present"), value }),
  ]);
}

export const ExplainRunViewSchema = z.strictObject({
  runId: z.string().min(1),
  traceId: z.string().min(1),
  workflowId: z.string().min(1),
  attempt: z.number().int().positive(),
  state: z.string().min(1),
  pause: z.enum(["requested", "paused"]).optional(),
  outcome: present(z.string().min(1)),
  dryRun: z.boolean(),
  writeSafetyCounts: DryRunWriteSafetyCountsSchema.optional(),
  resolvedInstance: z.record(z.string(), z.string()),

  omittedSteps: z.array(TimelineCategoryKeySchema),
  timeline: z.array(z.strictObject({
    nodeId: z.string().min(1),

    disposition: z.enum([
      "observed-this-attempt",
      "replayed-from-checkpoint",
      "operator-asserted",
      "not-run",
      "no-record",
    ]),
    detail: z.string().min(1),
  })),
  debugEvents: z.strictObject({ records: z.array(TimelineEventRecordSchema), after: z.number().int().nonnegative(),
    nextCursor: z.number().int().nonnegative(), through: z.number().int().nonnegative(),
    highWaterMark: z.number().int().nonnegative(), hasMore: z.boolean() }).optional(),
  reuse: z.array(z.strictObject({
    nodeId: z.string().min(1),
    kind: z.string().min(1),
    ageMs: z.number().int().nonnegative(),
    freshnessLimitMs: z.number().int().positive(),
  })),
  subjectBindings: z.array(z.strictObject({
    source: z.string().min(1),
    verdict: z.string().min(1),
    reason: z.string().min(1),
  })),
  failure: present(z.strictObject({
    failureId: z.string().min(1),
    fingerprint: z.string().min(1),
    code: z.string().min(1),
    summary: z.string().min(1),
    writeState: z.string().min(1),
    sameFingerprintSeen: z.number().int().positive(),
    causeCodes: z.array(z.string().min(1)),
    causeClasses: z.array(z.string().min(1)),
    signInRefusal: SignInRefusalSchema.optional(),
  })),
  lastSuccessfulAction: present(z.string().min(1)),
  openGate: present(z.string().min(1)),
  openDependency: present(z.string().min(1)),
  commandHistory: z.discriminatedUnion("state", [
    AbsenceSchema,
    z.strictObject({ state: z.literal("present"), entries: z.array(z.string().min(1)) }),
  ]),
  notifications: AbsenceSchema,
  writes: z.array(z.strictObject({
    writeIntentId: z.string().min(1),
    system: z.string().min(1),
    status: z.string().min(1),
    idempotencyKeyDigest: PublicTransactionKeyDigestSchema,
    proof: z.string().min(1),
  })),
  receipt: present(z.strictObject({
    receiptId: z.string().min(1),
    result: z.string().min(1),
    confidence: z.string().min(1),
    verification: z.array(z.strictObject({
      obligation: z.string().min(1),
      mandatory: z.boolean(),
      verdict: z.string().min(1),
    })),
    warnings: z.array(z.string().min(1)),
  })),
  nextSafeAction: z.string().min(1),
});
export type ExplainRunView = z.infer<typeof ExplainRunViewSchema>;

/* ── assembly ────────────────────────────────────────────────────────────── */

export interface ExplainRunEvidence {
  readonly run: RunRecord;
  readonly checkpoints: readonly RunCheckpointRecord[];
  readonly replayedCheckpoints?: readonly z.infer<typeof TimelineCheckpointReferenceSchema>[];
  readonly writes: readonly WriteIntentRecord[];
  readonly writeSafetyCounts?: ExplainRunView["writeSafetyCounts"];
  readonly failure?: FailureRecord;
  readonly sameFingerprintSeen?: number;
  readonly receipt?: RunEvidenceReceipt;
  readonly nodeIds: readonly string[];
  readonly dependencies: readonly { readonly nodeId: string; readonly state: string }[];
  /** Absent until the command projection exposes a by-run query (see below). */
  readonly commandHistory?: readonly string[];
  readonly debugEvents?: ExplainRunView["debugEvents"];
}

type Remediation = z.infer<typeof RemediationActionSchema>;

/** Causes reach an operator as codes and class names only: no stack text, paths, URLs or field values. */
export function debugRecordForOperator<T extends { readonly payload: { readonly kind: string } }>(record: T): T {
  if (record.payload.kind !== "debug") return record;
  const { stack: _stack, message, ...event } = (record.payload as unknown as { event: { stack?: string; message?: string } }).event;
  return { ...record, payload: { ...record.payload, event: message !== undefined && /^[A-Za-z_$][\w$]*$/u.test(message) ? { ...event, message } : event } };
}

function nextSafeAction(
  run: RunRecord,
  writes: readonly WriteIntentRecord[],
  failure: readonly Remediation[],
): string {
  const { lifecycle } = run;
  const pending = pendingInterruptOf(run);
  if ((pending === "paused" || pending === "pause-requested") && lifecycle.state !== "parked-write") {
    return pending === "pause-requested" ? "A pause is requested; the worker stops it after the current step. Then Resume or Cancel it from Logs."
      : run.pause?.origin === "operator" ? "Paused by you. It does not resume by itself. Resume or Cancel it from Logs."
      : `Paused for ${run.pause?.origin === "shutdown" ? "shutdown" : "sign-out"}. Relay resumes eligible work at the next start, after recovery.`;
  }
  switch (lifecycle.state) {
    case "terminal": {
      const { outcome } = lifecycle;
      switch (outcome) {
        case "done":
          return "Nothing. This run is settled; its receipt is the record.";
        case "failed":
          return failure.length === 0
            ? "The failure record names no remediation; investigate at the source before re-running."
            : failure.map((entry) => `[${entry.kind}] ${entry.message}`).join("\n              ");
        case "interrupted":
          return "Nothing by hand. Ref write-safety recovery will requeue or settle this run; a manual "
            + "transition here would race it.";
        case "cancelled":
        case "discarded":
        case "superseded":
          return `This run ended ${outcome}. Start a new run if the work still needs doing.`;
        default:
          throw new Error(`explain-unhandled-terminal-outcome: ${String(outcome satisfies never)}`);
      }
    }
    case "parked-write": {
      const intent = writes.find((candidate) => candidate.writeIntentId === lifecycle.writeIntentId);
      if (intent === undefined) {
        throw new Error(
          `run ${run.envelope.runId} is parked on write intent ${lifecycle.writeIntentId}, which Explain was not given`,
        );
      }
      return `Resolve the parked write through the typed operator commands only (ref write-safety §4.1): `
        + `intent ${lifecycle.writeIntentId} generation ${String(lifecycle.intentGeneration)}, `
        + `park code "${lifecycle.code}", ${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, hasProtectedTransactionInput(run))}. Never edit the row.`;
    }
    case "parked-gate":
      return `Resolve gate ${lifecycle.gateId}; the run resumes at node "${lifecycle.resumeAt}".`;
    case "queued":
      return lifecycle.notBefore === undefined
        ? "Nothing. A worker will claim this run."
        : `Nothing until ${lifecycle.notBefore}, when its backoff expires.`;
    default:
      return `Nothing. Worker ${lifecycle.workerId} holds the claim (last heartbeat ${lifecycle.heartbeatAt}).`;
  }
}

export function buildExplainRunView(evidence: ExplainRunEvidence, getRun?: (id: string) => RunRecord | undefined): ExplainRunView {
  const { run } = evidence;
  const { envelope, lifecycle } = run;
  const debugEvents = evidence.debugEvents === undefined ? undefined
    : { ...evidence.debugEvents, records: evidence.debugEvents.records.map(debugRecordForOperator) };
  for (const record of debugEvents?.records ?? []) {
    if (record.payload.kind !== "debug" || record.scope.kind !== "run" || record.scope.runId !== envelope.runId
      || record.workflow !== envelope.workflow) throw new Error("explain-debug-scope-mismatch");
  }
  const notRun = new Map(evidence.dependencies
    .filter((entry) => entry.state !== "resolved")
    .map((entry) => [entry.nodeId, entry.state]));
  const replayedCheckpoints = new Set((evidence.replayedCheckpoints ?? []).map(canonicalJsonStringify));
  const byNode = new Map(evidence.checkpoints
    .filter((record) => record.runId === envelope.runId
      || replayedCheckpoints.has(canonicalJsonStringify(timelineCheckpointReference(record))))
    .map((record) => [String(record.nodeId), record]));

  const timeline = evidence.nodeIds.map((nodeId) => {
    const record = byNode.get(nodeId);
    if (record === undefined) {
      const reason = notRun.get(nodeId);
      return reason === undefined
        ? {
          nodeId,
          disposition: "no-record" as const,
          detail: "no checkpoint and no closed not-run reason; this node did not reach a durable outcome",
        }
        : { nodeId, disposition: "not-run" as const, detail: `closed reason: ${reason}` };
    }
    if (record.assertion !== undefined) {
      return {
        nodeId,
        disposition: "operator-asserted" as const,
        detail: `the operator omitted step "${record.assertion.step}" at start; this node's output was `
          + `asserted at ${record.assertion.assertedAt} and observed by nobody`,
      };
    }
    const replayed = record.runId !== envelope.runId || record.attempt !== envelope.attempt
      || Number(record.claimGeneration) !== Number(run.claimGeneration);
    return {
      nodeId,
      disposition: replayed ? ("replayed-from-checkpoint" as const) : ("observed-this-attempt" as const),
      detail: replayed
        ? `checkpoint written by run ${record.runId} attempt ${String(record.attempt)} at ${record.writtenAt}`
        : `observed at ${record.writtenAt}`,
    };
  });

  const receiptProjection = evidence.receipt === undefined
    ? undefined
    : projectReceiptForOperator(evidence.receipt);
  const receipt = receiptProjection?.state === "available" ? receiptProjection.value : undefined;
  // Names come from the stored record: the protected projection drops debug text.
  const causes = evidence.failure === undefined ? { codes: [], classes: [] } : failureCauseNames(evidence.failure);
  const protectedInput = retainedRunProtectedBindings(evidence.run).length > 0;
  const failure = evidence.failure === undefined
    ? undefined
    : protectedInput
      ? projectFailureForOperator(evidence.failure, true)
      : evidence.failure;
  const lastSuccessful = [...(receipt?.actions ?? [])]
    .filter((action) => action.writeState !== "unknown" && action.writeState !== "attempting")
    .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt))
    .at(-1);

  return serveRunProjection(ExplainRunViewSchema, {
    runId: envelope.runId,
    traceId: envelope.traceId,
    workflowId: envelope.workflow,
    attempt: envelope.attempt,
    state: lifecycle.state,
    ...(run.pause === undefined ? {} : { pause: run.pause.state }),
    outcome: lifecycle.state === "terminal"
      ? { state: "present", value: lifecycle.outcome }
      : { state: "absent", reason: "this run has not settled" },
    dryRun: envelope.dryRun,
    ...(evidence.writeSafetyCounts === undefined ? {} : { writeSafetyCounts: evidence.writeSafetyCounts }),
    resolvedInstance: envelope.resolvedInstance,
    omittedSteps: [...new Set((envelope.stepOmissions ?? []).map((entry) => String(entry.step)))].sort(),
    timeline,
    ...(debugEvents === undefined ? {} : { debugEvents }),
    reuse: (receipt?.reuse ?? []).map((entry) => ({

      nodeId: receipt?.verification
        .find((row) => `observation:${row.id}` === entry.source)
        ?.obligation.replace(/^node\./, "") ?? "unknown",
      kind: entry.kind,
      ageMs: entry.ageMs,
      freshnessLimitMs: entry.freshnessLimitMs,
    })),
    subjectBindings: (receipt?.decisions ?? [])
      .filter((decision) => decision.kind === "identity")
      .map((decision) => ({ source: "receipt", verdict: decision.outcome, reason: decision.reason })),
    failure: failure === undefined
      ? { state: "absent", reason: "this run holds no structured failure record" }
      : {
        state: "present",
        value: {
          failureId: failure.failureId,
          fingerprint: failure.fingerprint,
          code: failure.code,
          summary: failure.summary,
          writeState: failure.writeState,
          sameFingerprintSeen: Math.max(1, evidence.sameFingerprintSeen ?? 1),
          causeCodes: causes.codes,
          causeClasses: causes.classes,
          // The protected projection drops debug. The refusal is closed vocabulary, so explain keeps it.
          ...(evidence.failure?.debug?.signInRefusal === undefined
            ? {}
            : { signInRefusal: evidence.failure.debug.signInRefusal }),
        },
      },
    lastSuccessfulAction: lastSuccessful === undefined
      ? {
        state: "absent",
        reason: receipt === undefined
          ? "no receipt exists yet, so no action has been attributed"
          : "this run recorded no completed action",
      }
      : {
        state: "present",
        value: `${lastSuccessful.kind} ${lastSuccessful.taskId} (${lastSuccessful.writeState}) at ${lastSuccessful.occurredAt}`,
      },
    openGate: lifecycle.state === "parked-gate"
      ? { state: "present", value: `${lifecycle.gateId} since ${lifecycle.parkedAt}; resumes at ${lifecycle.resumeAt}` }
      : { state: "absent", reason: "this run is not parked on a gate" },
    openDependency: lifecycle.state === "parked-write"
      ? {
        state: "present",
        value: `write intent ${lifecycle.writeIntentId} generation `
          + `${String(lifecycle.intentGeneration)} (${lifecycle.code})`,
      }
      : { state: "absent", reason: "this run is not blocked on a durable dependency" },
    commandHistory: evidence.commandHistory === undefined
      ? {
        state: "absent",
        reason: "authority indexes commands by id, not by run; the by-run command projection is "
          + "ref dashboard-surfaces's queue projection and is not wired into this command",
      }
      : { state: "present", entries: evidence.commandHistory },
    notifications: {
      state: "absent",
      reason: "no notification trigger is wired yet; the durable actor-keyed inbox is a separate "
        + "2g slice, so this run has none rather than none being shown",
    },
    writes: evidence.writes.map((intent) => ({
      writeIntentId: intent.writeIntentId,
      system: intent.system,
      status: intent.status,
      idempotencyKeyDigest: publicTransactionKeyDigest(intent.idempotencyKeyDigest, hasProtectedTransactionInput(run)),
      proof: intent.status === "committed"
        ? `binding proof ${intent.bindingProof.proofId}; completion proof confirmed ${intent.confirmedAt}`
        : intent.status === "observed-present"
          ? `no fresh binding proof — the permanent key was already satisfied, observed ${intent.observedAt}`
          : `binding proof ${intent.bindingProof.proofId}; NO completion proof (status ${intent.status})`,
    })),
    receipt: receipt === undefined
      ? {
        state: "absent",
        reason: lifecycle.state === "terminal"
          ? "this run is terminal but no receipt could be derived"
          : "a receipt states a settled verdict and this run has not settled",
      }
      : {
        state: "present",
        value: {
          receiptId: receipt.receiptId,
          result: receipt.result,
          confidence: receipt.confidence,
          verification: receipt.verification.map((row) => ({
            obligation: row.obligation,
            mandatory: row.mandatory,
            verdict: row.verdict,
          })),
          warnings: receipt.warnings.map((warning) => `${warning.code}: ${warning.summary}`),
        },
      },
    nextSafeAction: nextSafeAction(run, evidence.writes, failure?.remediation ?? []),
  }, run, getRun);
}

/* ── rendering ───────────────────────────────────────────────────────────── */

function section(title: string, lines: readonly string[]): readonly string[] {
  return [`  ${title}`, ...(lines.length === 0 ? ["    (none)"] : lines.map((line) => `    ${line}`)), ""];
}

function shown<Value>(
  resource: Readonly<{ state: "absent"; reason: string }> | Readonly<{ state: "present"; value: Value }>,
  render: (value: Value) => string,
): string {
  return resource.state === "present" ? render(resource.value) : `— ${resource.reason}`;
}

function signInRefusalLines(refusal: z.infer<typeof SignInRefusalSchema>): string {
  const check = refusal.check === undefined
    ? `sign-in step ${refusal.step}`
    : `sign-in check ${refusal.step}: ${refusal.check}`;
  const page = refusal.pageOrigin === "not-read" ? "page not read"
    : refusal.pageOrigin === "unreadable" ? "page unreadable"
    : refusal.pageOrigin === "unlisted" ? "page not listed"
    : refusal.pagePath === undefined ? `page ${refusal.pageOrigin} (path not listed)`
    : `page ${refusal.pageOrigin}${refusal.pagePath}`;
  return `\n    ${check}\n    ${page}`;
}

export function renderExplainRun(view: ExplainRunView): string {
  const instances = Object.entries(view.resolvedInstance)
    .map(([system, instance]) => `${system}=${instance}`)
    .join(" ");
  return [
    `run ${view.runId}  trace ${view.traceId}  workflow ${view.workflowId}  attempt ${String(view.attempt)}`,
    "",
    ...section("state", [
      `${view.state}${view.pause === undefined ? "" : ` (${view.pause === "paused" ? "paused" : "pause requested"})`}${shown(view.outcome, (outcome) => ` → ${outcome}`)}`,
      `dryRun=${String(view.dryRun)}  instances: ${instances === "" ? "(none resolved)" : instances}`,
    ]),
    ...section("omitted steps", view.omittedSteps.map((step) =>
      `${step} — omitted at start; its nodes are operator-asserted or did not run`)),
    ...section("node timeline", view.timeline.map((entry) =>
      `${entry.nodeId.padEnd(22)} ${entry.disposition.padEnd(26)} ${entry.detail}`)),
    ...section("run-scoped debug events", view.debugEvents === undefined ? ["unavailable: timeline reader was not supplied"]
      : [...view.debugEvents.records.map(record => `${String(record.cursor)} ${record.occurredAt} ${JSON.stringify(record.payload)}`),
        `nextCursor=${String(view.debugEvents.nextCursor)} through=${String(view.debugEvents.through)} hasMore=${String(view.debugEvents.hasMore)}`]),
    ...section("checkpoint reuse", view.reuse.map((entry) =>
      `${entry.nodeId.padEnd(22)} ${entry.kind.padEnd(12)} age ${String(entry.ageMs)}ms of ${String(entry.freshnessLimitMs)}ms`)),
    ...section("subject bindings", view.subjectBindings.map((entry) => `${entry.verdict}: ${entry.reason}`)),
    ...section("failure", [shown(view.failure, (failure) =>
      `${failure.code} (${failure.writeState}) fingerprint ${failure.fingerprint}\n`
      + `    seen ${String(failure.sameFingerprintSeen)}× · ${failure.summary}\n`
      + `    causes: ${[...failure.causeCodes, ...failure.causeClasses].join(", ") || "(none)"}`
      + (failure.signInRefusal === undefined ? "" : signInRefusalLines(failure.signInRefusal)))]),
    ...section("last successful action", [shown(view.lastSuccessfulAction, (value) => value)]),
    ...section("open gate", [shown(view.openGate, (value) => value)]),
    ...section("open dependency", [shown(view.openDependency, (value) => value)]),
    ...section("command history", view.commandHistory.state === "present"
      ? view.commandHistory.entries
      : [`— ${view.commandHistory.reason}`]),
    ...section("notifications", [`— ${view.notifications.reason}`]),
    ...section("write intent / proof", view.writes.map((entry) =>
      `${entry.system} ${entry.status.padEnd(18)} ${entry.writeIntentId}\n`
      + `    ${idempotencyKeyDigestReference(entry.idempotencyKeyDigest)}\n`
      + `    ${entry.proof}`)),
    ...section("evidence receipt", [shown(view.receipt, (receipt) => [
      `${receipt.result} (confidence ${receipt.confidence}) · ${receipt.receiptId}`,
      ...receipt.verification.map((row) =>
        `    ${row.mandatory ? "[mandatory]" : "[optional] "} ${row.obligation.padEnd(40)} ${row.verdict}`),
      ...receipt.warnings.map((warning) => `    ! ${warning}`),
    ].join("\n"))]),
    ...section("next safe action", [view.nextSafeAction]),
  ].join("\n");
}
