import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { RunPanel } from "../../models/dashboard/subscription.js";
import type { StartPlanWire } from "../../models/dashboard/start-plan.js";
import { createRunLaunchService } from "../surfaces/run-start/run-launch-model.js";
import type { DashboardClient } from "../client/index.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { CommandOutcome, CommandExecutionScope } from "../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView, type CommandAttemptView } from "../app/commands/command-outcome.js";
import { batchMemberRetryAction, batchMemberRetrySourceMatches, childRetrySourceMatches, composeCommandRequest, verifyShellCommandEffect } from "../app/commands/command-dispatch.js";
import { DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../rules/commands/commands.js";
import type { DecisionOptionWire } from "../../models/dashboard/run-decision.js";
import { answeredRow, decisionAnswerValid, failureCardFacts, lookupTyped, type LogDecisionAnswer } from "../surfaces/run-detail/logs/log-decision-model.js";
import { identityCeremonyFor } from "../surfaces/run-detail/identity/identity-ceremony.js";
import { projectFailureDisplay } from "../../models/dashboard/failure-display.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import type { ParkedWriteDetailWire, RunDetailWire } from "../../models/dashboard/run-detail.js";
import { logRowsOf } from "../surfaces/run-detail/logs-model.js";
import type { LogEntry, LogScreenshot, LogStep } from "../surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../surfaces/run-detail/logs/log-timeline-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import type { PendingCommand } from "../surfaces/shared/actions/actions.js";
import { formatDuration, formatTimeWithSeconds } from "../lib/date-format.js";
import { plainStepLabel } from "./log-display.js";
import { REPLACED_READING, typedValuesEntry, usesTypedEntry } from "../surfaces/run-detail/logs/typed-values-model.js";
import { ucpathFoundPresentation, type UcpathFoundDecision, type UcpathFoundPresentation } from "../surfaces/run-detail/logs/ucpath-found-model.js";
import { workbookReferenceChoiceId, workbookReferenceLogDecision, workbookReferenceMatchesReplay, workbookReferenceTimelineEvent, workbookWriteLogStep, workbookWriteMatchesReplay, type WorkbookReferenceChoice, type WorkbookWrite } from "../surfaces/run-detail/logs/workbook-write-model.js";
import {
  gateTimelineOwner, keepRunLogs, keptRunLogsState, requireNative, requireOrder, RunLogIdentityError,
  runPanelSnapshot, sameHeldOccurrence, validateRunLogSnapshot, type RowIdentity, type RunLogAuthority, type RunLogSnapshot,
} from "./run-log-adapter.js";
import {
  cancelledEnding, entryWithSystem, failureScreenshotReason, heldSteps, identityRefusalReason,
  noScreenshotLine, reasoned, runDecisionStep, systemName, TIMELINE_STATE, WRITE_STATE_NOTE,
} from "./run-log-notes.js";

export function projectRunLogs(snapshot: RunLogSnapshot, client: Pick<DashboardClient, "artifactUrl">): Readonly<{
  steps: readonly LogStep[]; timeline: readonly LogTimelineStage[];
  ucpathFindings?: Readonly<{ stepId: string; attemptLabel: string; presentation: UcpathFoundPresentation }>;
}> {
  const { categories, categoryOf } = validateRunLogSnapshot(snapshot);
  const { detail, logs, sections } = snapshot;
  const order = new Map<string, number>();
  const groupable = new Set<string>();
  const node = new Map<string, string | undefined>();
  const captures = sections.find(section => section.section === "captures");
  const screenshotsOf = (row: ReturnType<typeof logRowsOf>[number]): readonly LogScreenshot[] => {
    const association = row.kind === "note" ? row.note.screenshot : undefined;
    if (association !== undefined) {
      const native = requireNative(row.native);
      if (captures === undefined && detail.captures?.state === "error"
        && detail.captures.code === "DIAGNOSTIC_BUNDLE_BYTES_MISSING") return [];
      if (captures?.section !== "captures" || captures.payload.runId !== native.runId) throw new RunLogIdentityError("RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH");
      const matches = captures.payload.artifacts.flatMap(capture => {
        const artifact = capture.artifact;
        if (artifact.artifactId !== association.artifactId || artifact.mediaKind !== "image") return [];
        return capture.origins.flatMap(origin => {
          const capturedAt = origin.capturedAt;
          if (origin.bundleId !== association.bundleId || origin.browserCapture === undefined
            || origin.browserCapture.nodeId !== native.nodeId || origin.browserCapture.attempt !== native.attempt
            || origin.browserCapture.sessionId !== association.sessionId || capturedAt === undefined) return [];
          return [{ artifact, origin, capturedAt }];
        });
      });
      if (matches.length !== 1) throw new RunLogIdentityError("RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH");
      const { artifact, capturedAt, origin } = matches[0];
      const boundary = origin.browserCapture?.boundary;
      const label = boundary === "before-submit" ? "Before submit" : boundary === "after-submit" ? "After submit" : undefined;
      return [{ logId: row.logId, src: client.artifactUrl(artifact.artifactId), alt: label ?? "Browser capture", time: formatTimeWithSeconds(capturedAt),
        ...(label === undefined ? {} : { label }), ...(boundary === undefined ? {} : { boundary }), width: artifact.width, height: artifact.height, kind: boundary === "before-submit" ? "form" : "browser" }];
    }
    return [];
  };
  const rows = logRowsOf(logs, "projection");
  const observedCauses = new Set<string>();
  const steps = rows.flatMap((row): LogStep[] => {
    if (row.kind !== "transaction-fenced") groupable.add(row.logId);
    order.set(row.logId, requireNative(row.native).order);
    node.set(row.logId, requireNative(row.native).nodeId);
    const at = row.kind === "note" ? row.note.at : row.at;
    const time = formatTimeWithSeconds(at);
    const screenshots = screenshotsOf(row);
    let entry: LogEntry | undefined;
    if (row.kind === "observed") {
      const fields = row.displayFields?.flatMap((field, index) => {
        if ("unread" in field) return [{ id: `${row.logId}:${index}`, time, kind: "read" as const, label: field.label, value: "Couldn't read", unread: true as const }];
        if (field.causal !== undefined) {
          const key = canonicalJsonStringify([field.direction, field.causal]);
          if (observedCauses.has(key)) return [];
          observedCauses.add(key);
        }
        return [{ id: `${row.logId}:${index}`, time, kind: field.direction === "read" ? "read" as const : "fill" as const, label: field.label, value: field.value }];
      }) ?? [];
      entry = fields.length > 0 ? { kind: "fields", id: row.logId, fields, screenshots }
        : screenshots.length > 0 ? { kind: "decision", id: `${row.logId}:captures`, time, decision: { title: "Screenshot", state: "recorded", screenshots } } : undefined;
    }
    else if (row.kind === "transaction-fenced") entry = { kind: "note", id: row.logId, time, message: "Write fenced; submission is not confirmed." };
    else if (row.note.screenshot !== undefined) entry = screenshots.length === 0
      ? { kind: "note", id: row.logId, time, message: "Screenshot unavailable." } : undefined;
    else if (row.note.operatorAction !== undefined) entry = row.note.operatorAction.kind === "screenshot"
      ? { kind: "note", id: row.logId, time, message: "No screenshot: it could not be saved." } : undefined;
    else if (row.note.level === "info" && row.note.fields !== undefined) entry = undefined;
    else entry = { kind: "note", id: row.logId, time, message: row.note.message, ...(row.note.level === "error" ? { tone: "danger" } : {}) };
    if (entry?.kind === "note" && row.kind === "note" && row.note.fields?.some(field => field.key === "code" && field.kind === "text" && field.value === "BROWSER_SCREENSHOT_CAPTURE_FAILED")) {
      const boundary = row.note.fields.find(field => field.key === "boundary" && field.kind === "text")?.value;
      const proved = sections.some(section => section.section === "failure" && section.payload.state === "available"
        && section.payload.value.nodeId === requireNative(row.native).nodeId
        && section.payload.value.attempt === requireNative(row.native).attempt
        && (section.payload.value.writeState === "committed" || section.payload.value.writeState === "verified"));
      if (boundary === "before-submit" || boundary === "after-submit") entry = { ...entry, tone: "danger",
        captureFailure: boundary === "before-submit" ? "pre-submit-failed" : proved ? "post-submit-proved" : "post-submit-unknown" };
      else {
        const reason = row.note.fields.find(field => field.key === "reason" && field.kind === "text")?.value;
        const captureFailure = row.note.fields.find(field => field.key === "captureFailure" && field.kind === "text")?.value;
        // The failed step's card already says why it has no screenshot.
        const told = sections.some(section => section.section === "failure" && section.payload.state === "available"
          && section.payload.value.nodeId === requireNative(row.native).nodeId && section.payload.value.attempt === requireNative(row.native).attempt
          && failureScreenshotReason(section.payload.value) !== undefined);
        entry = told ? undefined : typeof reason === "string"
          ? { ...entry, message: noScreenshotLine(reason, typeof captureFailure === "string" && captureFailure !== reason ? captureFailure : undefined) } : entry;
      }
    }
    if (entry?.kind === "note" && row.kind === "note" && row.note.operatorAction === undefined
      && row.note.screenshot === undefined && entry.message === row.note.message) entry = { ...entry, indexedMessage: true };
    const entries: LogEntry[] = entry === undefined ? [] : [entry];
    if (row.kind !== "observed" && screenshots.length > 0) entries.push({ kind: "decision", id: `${row.logId}:captures`, time,
      decision: { title: "Screenshot", state: "recorded", screenshots } });
    if (entries.length === 0) return [];
    return [{ id: row.logId, time, title: row.kind === "note" ? row.note.screenshot === undefined ? "Run note" : "Screenshot" : row.producer.step,
      ...(row.kind !== "note" && row.producer.system !== undefined ? { system: row.producer.system }
        : row.kind === "note" && row.note.operatorAction?.system !== undefined ? { system: row.note.operatorAction.system } : {}), entries }];
  });
  for (const section of sections) {
    if (section.section === "workbook-writes") {
      for (const operation of section.payload.operations) { order.set(operation.native.eventId, operation.native.order); steps.push(workbookWriteLogStep(operation)); }
      for (const choice of section.payload.referenceChoices ?? []) {
        const id = workbookReferenceChoiceId(choice), event = workbookReferenceTimelineEvent(choice, detail);
        const time = choice.resolution.state === "resolved" ? formatTimeWithSeconds(choice.resolution.resolvedAt) : event === undefined ? "—" : formatTimeWithSeconds(event.at);
        order.set(id, choice.native.order); node.set(id, event?.native?.nodeId ?? choice.native.nodeId);
        steps.push({ id, time, title: "Look up in roster", entries: [{ kind: "decision", id, time, decision: workbookReferenceLogDecision(choice) }] });
      }
    } else if (section.section === "parked-write") {
      const write = section.payload;
      const checked = write.lastCheck;
      const message = checked === undefined ? write.parkedMessage
        : formatErrorCatalogFailure(createErrorCatalogFailure(checked.code, {})).text;
      order.set(write.writeIntentId, requireNative(write.native).order); node.set(write.writeIntentId, requireNative(write.native).nodeId);
      steps.push({ id: write.writeIntentId, time: formatTimeWithSeconds(write.parkedAt), title: "Write parked", system: write.system,
        entries: [{ kind: "decision", id: write.writeIntentId, time: formatTimeWithSeconds(write.parkedAt), decision: { title: write.decision?.title ?? "Write parked", state: "parked",
          message, ...(write.decision === undefined || detail.header.workflowUnavailable === true ? {} : { served: write.decision }) } }] });
    } else if (section.section === "failure" && section.payload.state === "available") {
      const failure = section.payload.value;
      const message = (failure.code === "CRM_SIGN_IN_FAILED" ? failure.display?.observation : undefined)
        ?? operatorFailureSentence(failure.code);
      const failureTitle = failure.display?.title ?? projectFailureDisplay(failure).title;
      const noScreenshot = failureScreenshotReason(failure);
      order.set(failure.failureId, requireNative(failure.native).order); node.set(failure.failureId, requireNative(failure.native).nodeId);
      steps.push({ id: failure.failureId, time: formatTimeWithSeconds(failure.occurredAt), title: failureTitle,
        entries: [{ kind: "decision", id: failure.failureId, time: formatTimeWithSeconds(failure.occurredAt), decision: { title: failureTitle,
          state: failure.writeState === "unknown" && failure.code !== "RUN_READ_BACK_FAILED" ? "unconfirmed" : "failed", message, ...failureCardFacts(failure.display),
          ...(failure.writeState === "not-attempted" ? { footer: WRITE_STATE_NOTE[failure.writeState] } : { caution: WRITE_STATE_NOTE[failure.writeState] }),
          ...(noScreenshot === undefined ? {} : { unavailableCapture: noScreenshot }),
          ...(failure.decision === undefined ? {} : { served: failure.decision }) } }] });
    } else if (section.section === "identity-gate" && section.payload.state === "available") {
      const gate = section.payload.value;
      const ceremony = identityCeremonyFor(gate);
      order.set(gate.gateRef, requireOrder(gate.order)); node.set(gate.gateRef, gateTimelineOwner(detail, gate)?.native?.nodeId ?? (detail.gate.state === "open" ? detail.gate.nodeId : undefined));
      steps.push({ id: gate.gateRef, time: formatTimeWithSeconds(gate.parkedAt), title: plainStepLabel(gate.label),
        entries: [{ kind: "decision", id: gate.gateRef, time: formatTimeWithSeconds(gate.parkedAt), decision: { title: gateOpen(detail) && gate.decision !== undefined ? gate.decision.title : plainStepLabel(gate.label), state: "review",
          message: gate.reason,
          comparison: gate.comparisons.map(comparison => ({ label: comparison.label, expected: comparison.request, observed: comparison.ucpath })),
          ...(ceremony.kind === "confirm" ? { field: { label: "Approving employee", value: `${ceremony.option.displayName} · ${directIdentifierDisplay(ceremony.option.maskedEid)}`,
            outcome: ceremony.option.origin } } : {}),
          ...(gateOpen(detail) && gate.decision !== undefined ? { served: gate.decision } : {}),
          ...(detail.gate.state === "resolved" && detail.gate.answer !== undefined ? { answered: detail.gate.answer } : {}) } }] });
    }
  }
  const decisionEvents = new Set(sections.flatMap(section => section.section === "identity-gate" && section.payload.state === "available"
    ? [gateTimelineOwner(detail, section.payload.value)?.native?.eventId ?? []].flat() : section.section === "workbook-writes"
      ? (section.payload.referenceChoices ?? []).map(choice => choice.native.eventId) : []));
  let gateDecisionShown = false;
  for (const event of detail.timeline.events) {
    if (decisionEvents.has(requireNative(event.native).eventId)) continue;
    // A served gate-arm decision (open) or its recorded answer (resolved) takes the gate's own timeline line.
    const gate = detail.gate;
    const gateCard = gateDecisionShown || gate.state === "absent" || gate.nodeId === undefined || requireNative(event.native).nodeId !== gate.nodeId ? undefined
      : gate.state === "open" && event.state === "blocked" && gate.decision !== undefined ? { title: gate.decision.title, served: gate.decision }
        : gate.state === "resolved" && gate.answer !== undefined ? { title: plainStepLabel(gate.label), answered: gate.answer } : undefined;
    if (gateCard !== undefined && gate.state !== "absent") {
      gateDecisionShown = true;
      const time = formatTimeWithSeconds(event.at);
      order.set(gate.gateId, requireNative(event.native).order); node.set(gate.gateId, requireNative(event.native).nodeId);
      steps.push({ id: gate.gateId, time, title: plainStepLabel(gate.label), entries: [{ kind: "decision", id: gate.gateId, time, decision: { state: "review", ...gateCard } }] });
      continue;
    }
    // Every step that started or finished has its own row with its own title, state and time, beside any failure card.
    if (event.state === "pending") continue;
    const time = formatTimeWithSeconds(event.at);
    groupable.add(event.noteId);
    order.set(event.noteId, requireNative(event.native).order); node.set(event.noteId, requireNative(event.native).nodeId);
    const state = { done: "Done", active: "Running", failed: "Failed", blocked: "Waiting", cancelled: "Cancelled", skipped: "Skipped" }[event.state];
    const reason = event.notRun.state === "present" ? event.notRun.reason : undefined;
    const typed = detail.timeline.steps?.find(category => category.key === event.categoryKey)?.typedValues;
    const typedFields = typed?.fields.length ?? 0;
    const replacedReading = event.state === "skipped" && reason === "operator-asserted" && typedFields > 0;
    // A form action, or a step whose form types nothing, was done outside Relay; a read or gate turned off was replaced by typed values.
    const byHand = typed?.doneByHand?.some(nodeId => nodeId === requireNative(event.native).nodeId) === true;
    const why = reason === "step-omitted" && typedFields > 0 && !byHand ? "operator-asserted" : reason;
    const recorded = event.state === "done" || event.state === "active" || event.state === "failed" ? event.state : undefined;
    steps.push({ id: event.noteId, time, title: plainStepLabel(event.label), entries: [{ kind: "note", id: event.noteId, time,
      message: replacedReading ? REPLACED_READING : recorded !== undefined ? `${plainStepLabel(event.label)} · ${state}` : reasoned(state, why),
      ...(recorded === undefined ? {} : { state: recorded }), ...(recorded === "failed" ? { tone: "danger" as const } : {}) }] });
  }
  if (new Set(steps.map(step => step.id)).size !== steps.length) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_DUPLICATE");
  const orderOf = (id: string): number => {
    const value = order.get(id);
    if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
    return value;
  };
  steps.sort((left, right) => orderOf(left.id) - orderOf(right.id));
  const systemOf = new Map(steps.flatMap(step => step.system === undefined || node.get(step.id) === undefined ? [] : [[node.get(step.id), step.system] as const]));
  const grouped: LogStep[] = [];
  let previousKey: string | undefined;
  for (const step of steps) {
    const nodeId = node.get(step.id);
    const category = categoryOf(nodeId);
    const system = step.system ?? category?.system ?? systemOf.get(nodeId);
    const key = JSON.stringify([category?.key ?? step.id, system]);
    const previous = grouped.at(-1);
    if (previous !== undefined && key === previousKey && groupable.has(previous.id) && groupable.has(step.id)) {
      grouped[grouped.length - 1] = { ...previous, entries: [...previous.entries, ...step.entries] };
    } else grouped.push({ ...step, title: category === undefined ? step.title : plainStepLabel(category.label), ...(system === undefined ? {} : { system }) });
    previousKey = key;
  }
  const withTyped = grouped.map((step): LogStep => {
    const category = categoryOf(node.get(step.id));
    if (category?.typedValues === undefined && category?.usesTyped === undefined) return step;
    const lead = [...category.typedValues === undefined ? [] : [typedValuesEntry(step.id, step.time, category.typedValues)],
      ...category.usesTyped === undefined ? [] : [usesTypedEntry(step.id, step.time, category.usesTyped)]];
    return { ...step, entries: [...lead, ...step.entries] };
  });
  const named = withTyped.map(({ system: raw, ...step }): LogStep => {
    const system = systemName(raw);
    return system === undefined ? step : { ...step, system, entries: step.entries.map(entry => entryWithSystem(entry, system)) };
  });
  const timeline: LogTimelineStage[] = categories.map(category => {
    const first = grouped.find(step => categoryOf(node.get(step.id)) === category);
    const stageSystem = systemName(category.system);
    if (category.key === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISSING");
    return { id: category.key, label: plainStepLabel(category.label), state: category.state === "replayed" ? "completed" : TIMELINE_STATE[category.state],
      ...(first === undefined ? {} : { stepId: first.id, time: first.time }),
      ...(stageSystem === undefined ? {} : { system: stageSystem }),
      ...(category.durationSec === undefined ? {} : { durationLabel: formatDuration(category.durationSec) }),
      substeps: category.members.map(member => {
        if (member.nodeId === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
        return { id: member.nodeId, label: plainStepLabel(member.label),
        state: member.state === "replayed" ? "completed" : TIMELINE_STATE[member.state],
        ...(member.durationSec === undefined ? {} : { durationLabel: formatDuration(member.durationSec) }) }; }) };
  });
  const findings = sections.find(section => section.section === "parked-write" && section.payload.ucpathFindings !== undefined);
  const recorded = named.length > 0 ? named : heldSteps(detail.heldBeforeStart);
  return { steps: [...recorded, ...runDecisionStep(detail.decision, detail.decision?.type === "paused" && detail.pausedAt !== undefined ? formatTimeWithSeconds(detail.pausedAt) : lastRecordedTime(recorded) ?? (detail.timeline.events.length === 0 ? undefined : formatTimeWithSeconds(detail.timeline.events.reduce((latest, event) => event.at > latest ? event.at : latest, detail.timeline.events[0]?.at ?? "")))), ...cancelledEnding(detail.cancellation)], timeline,
    ...(findings?.section !== "parked-write" || findings.payload.ucpathFindings === undefined ? {} : { ucpathFindings: {
      stepId: findings.payload.writeIntentId, attemptLabel: `Attempt ${findings.payload.runAttempt}`,
      presentation: ucpathFoundPresentation(findings.payload.ucpathFindings),
    } }) };
}

/** The run-level card is stamped at the last recorded row, not at its stage's heading. */
function lastRecordedTime(steps: readonly LogStep[]): string | undefined {
  const last = steps.at(-1), entry = last?.entries.at(-1);
  return entry !== undefined && "time" in entry && typeof entry.time === "string" ? entry.time : last?.time;
}

function gateOpen(detail: RunDetailWire): boolean {
  return detail.gate.state === "open" && detail.gate.nodeId !== undefined && detail.captures !== undefined && detail.captures.state !== "error";
}

export type RunWiringState = Readonly<{ state: "loading" | "loaded" | "failed"; snapshot?: RunLogSnapshot; error?: string; retryable?: boolean; diagnostic?: unknown }>;

/** The failed state of a panel the server refused, worded as the route's refusal was. */
function refusedPanelState(error: Extract<RunPanel, { state: "refused" }>["error"]): RunWiringState {
  if (error.code === "LOGS_IDENTITY_REFUSED") return { state: "failed", retryable: false, diagnostic: error, error: identityRefusalReason(undefined) };
  const catalog = error.code === "RUN_LOG_DISPLAY_VALUE_UNMAPPED" ? "RUN_LOG_DISPLAY_VALUE_UNMAPPED" : "DASHBOARD_READ_FAILED";
  return { state: "failed", retryable: error.retryable, diagnostic: error, error: formatErrorCatalogFailure(createErrorCatalogFailure(catalog, {})).text };
}

/** What the run panel shows for the row: nothing yet, a refusal as the route would have answered it, a panel
 * that has not caught up with the row, or the validated composite. */
function streamedRunState(client: Pick<DashboardClient, "artifactUrl">, authority: RunLogAuthority, row: RowIdentity, panel: RunPanel | undefined, behind: boolean): RunWiringState {
  if (panel === undefined) return keptRunLogsState(client, authority, row) ?? { state: "loading" };
  if (panel.state === "refused") return refusedPanelState(panel.error);
  try {
    // A panel the stream delivered below its own day's row is invalid whatever row is rendered: the row on screen may
    // still be the older one the panel matches.
    if (behind) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
    const snapshot = runPanelSnapshot(row, panel);
    // Logs projects this snapshot while it renders; a panel the projection refuses fails here, inside the subscribed
    // panel, so the next valid value replaces it.
    projectRunLogs(snapshot, client);
    if (snapshot.detail.rowRevision >= row.rowRevision) return { state: "loaded", snapshot };
    // A panel the row moved ahead of is catching up.
    return { state: "loading", snapshot };
  } catch (cause) {
    // A panel that fails a check is failed whatever the row's revision, until the stream replaces it; only a validated
    // older panel is loading. A log page the checks cannot read fails here too, not in the Logs error boundary.
    if (cause instanceof RunLogIdentityError) return { state: "failed", retryable: false, diagnostic: cause, error: identityRefusalReason(cause) };
    return { state: "failed", retryable: false, diagnostic: cause, error: formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_READ_FAILED", {})).text };
  }
}

interface GateCommandOwner {
  readonly client: DashboardClient;
  readonly runId: string;
  readonly day: string | undefined;
  readonly epoch: DashboardCommandBinding["authority"]["epoch"] | undefined;
  readonly dayRequest: object | undefined;
  readonly scope: CommandExecutionScope | undefined;
}

/** Shows the served confirmation for a decision and calls `onConfirmed` only when the operator confirms it. */
export type RunWiringConfirm = (pending: PendingCommand, onConfirmed: () => void) => void;

/** `source` is the failure id or identity gate ref whose served correction prepared this start. */
interface CorrectionLaunch { readonly envelope: DashboardCommandRequest; readonly sourceVersion: number; readonly source: string; readonly plan: StartPlanWire }
const correctionLaunches = new WeakMap<CommandExecutionScope, Map<string, CorrectionLaunch>>();

type RunCommandState = "pending" | "uncertain" | "refused" | "settled";

/** The Logs decision card's command state, read from the shared outcome. A landed command whose target moved on stays refused. */
export function runCommandState(view: CommandAttemptView): RunCommandState {
  switch (view.view) {
    case "pending": return "pending";
    case "landed": return "settled";
    case "unknown": return "uncertain";
    case "superseded": case "conflict": case "confirmation-required": case "rejected": case "call-refused": case "not-sent": case "bulk": return "refused";
  }
}

/** A settled command refreshes the day when it landed, or when one of the two workbook resolves was refused. */
export function runCommandRefreshesDay(view: CommandAttemptView, type: string): boolean {
  return view.view === "landed" || (view.view === "rejected" || view.view === "call-refused")
    && (type === "resolve-workbook-row" || type === "resolve-workbook-reference-row");
}

/** How long a landed command waits for the stream to carry its row before the day is reopened. */
export const ROW_REVISION_WAIT_MS = 5000;

/** The row version a command acted on, when its target names one for this run. `expectedRevision` belongs to a document
 * (such as an OCR review), not to the run row, so it names no row to wait for. */
export function commandRowRevision(envelope: DashboardCommandRequest, runId: string): number | undefined {
  const target: unknown = "target" in envelope ? envelope.target : undefined;
  if (typeof target !== "object" || target === null || !("runId" in target) || target.runId !== runId || !("expectedVersion" in target)) return undefined;
  return typeof target.expectedVersion === "number" ? target.expectedVersion : undefined;
}

/** A landed command waits for its row past the revision it acted on. The row may already be there (stream first); a row that
 * never arrives reopens the day rather than assuming the command took effect. */
export function createRowWait(ms = ROW_REVISION_WAIT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined, past = 0;
  const stop = () => { clearTimeout(timer); timer = undefined; };
  return {
    /** `reopen` is the original command owner's; it is dropped with the wait when that owner is replaced. */
    wait(actedOn: number, held: number, reopen: () => void) {
      stop();
      if (held > actedOn) return;
      past = actedOn;
      timer = setTimeout(() => { timer = undefined; reopen(); }, ms);
    },
    observe(held: number) { if (timer !== undefined && held > past) stop(); },
    stop,
  };
}

export function useRunWiring(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined, confirm?: RunWiringConfirm) {
  const { row } = selection;
  const rows = binding?.authority.dayState.rows;
  const subscribeRows = useCallback((listener: () => void) => rows?.subscribe(listener) ?? (() => undefined), [rows]);
  const panel = useSyncExternalStore(subscribeRows, () => rows?.runPanel(row.runId));
  const authority = useMemo<RunLogAuthority>(() => ({ epoch: binding?.authority.epoch, actorId: binding?.scope.actorId }), [binding?.authority.epoch, binding?.scope.actorId]);
  // A day frame re-serves the row as a new object; only its identity and revision change what the panel shows.
  const { runId, attempt, traceId, workflowId, rowRevision } = row;
  const behind = panel !== undefined && rows?.deliveredBehindRow(panel) === true;
  const value = useMemo(() => streamedRunState(client, authority, { runId, attempt, traceId, workflowId, rowRevision }, panel, behind), [client, authority, runId, attempt, traceId, workflowId, rowRevision, panel, behind]);
  useEffect(() => { if (value.snapshot !== undefined && value.state === "loaded") keepRunLogs(client, authority, value.snapshot); }, [client, authority, value]);
  const commandOwner = useMemo<GateCommandOwner>(() => ({ client, runId: row.runId, day: binding?.authority.day,
    epoch: binding?.authority.epoch, dayRequest: binding?.authority.dayState.request, scope: binding?.scope }),
  [client, row.runId, binding?.authority.day, binding?.authority.epoch, binding?.authority.dayState.request, binding?.scope]);
  const currentCommandOwner = useRef(commandOwner);
  currentCommandOwner.current = commandOwner;
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const [command, setCommand] = useState<{ owner: GateCommandOwner; envelope: DashboardCommandRequest; state: RunCommandState; feedback?: string }>();
  const rowWait = useMemo(() => createRowWait(), []);
  const heldRevision = useRef(rowRevision);
  heldRevision.current = rowRevision;
  useEffect(() => { rowWait.observe(rowRevision); }, [rowWait, rowRevision]);
  useEffect(() => () => rowWait.stop(), [rowWait, commandOwner]);
  const commandRef = useRef(command);
  commandRef.current = command;
  const gate = value.state === "loaded" ? value.snapshot?.sections.find(section => section.section === "identity-gate") : undefined;
  const detail = value.snapshot?.detail;
  const workflowAvailable = row.workflowUnavailable !== true && detail?.header.workflowUnavailable !== true;
  const batchRetry = batchMemberRetryAction(row);
  const detailGate = detail?.gate;
  const parked = value.state === "loaded" ? value.snapshot?.sections.find(section => section.section === "parked-write") : undefined;
  const failure = value.state === "loaded" ? value.snapshot?.sections.find(section => section.section === "failure" && section.payload.state === "available") : undefined;
  const workbookWrites = value.state === "loaded" ? value.snapshot?.sections.find(section => section.section === "workbook-writes") : undefined;
  const correctionCommand = useMemo(() => {
    if (binding === undefined) return undefined;
    let launches = correctionLaunches.get(binding.scope);
    if (launches === undefined) { launches = new Map(); correctionLaunches.set(binding.scope, launches); }
    return launches;
  }, [binding]);
  const launch = useMemo(() => binding === undefined ? undefined : createRunLaunchService(client, binding.scope.actorId,
    { uuid: () => crypto.randomUUID(), now: () => binding.authority.now() }), [client, binding]);
  const matchesGate = useCallback((envelope: DashboardCommandRequest) => envelope.family === "gate" && envelope.type === "answer-gate-arm"
    ? detailGate?.state === "open" && row.rowRevision.valueOf() === envelope.target.expectedVersion.valueOf()
      && detailGate.decision?.options.some(({ send }) => send.via === "gate-arm" && send.gateNodeId === envelope.target.gateId.valueOf()
        && send.expectedVersion === envelope.target.expectedVersion.valueOf() && send.arm === envelope.payload.arm) === true
    : envelope.family === "gate" && gate?.section === "identity-gate" && gate.payload.state === "available"
    && detailGate?.state === "open" && detailGate.nodeId?.valueOf() === envelope.target.gateId.valueOf() && gate.payload.value.expectedVersion === envelope.target.expectedVersion
    && row.rowRevision.valueOf() === envelope.target.expectedVersion.valueOf(), [gate, detailGate, row.rowRevision]);
  const matchesDecision = useCallback((envelope: DashboardCommandRequest) => {
    if (!workflowAvailable) return false;
    if (envelope.family === "gate") return matchesGate(envelope);
    if (envelope.family === "run" && envelope.type === "retry" && detail?.childRetry?.kind === "command") {
      const composed = composeCommandRequest(detail.childRetry, { runId: row.runId, expectedVersion: row.rowRevision }, {
        actorId: envelope.requestedBy, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt, childRetry: detail.childRetry });
      return composed.state === "ready" && canonicalJsonStringify(composed.request) === canonicalJsonStringify(envelope);
    }
    if (envelope.family === "run" && envelope.type === "retry" && row.parent !== null) return envelope.target.runId === row.runId
      && envelope.target.expectedVersion.valueOf() === row.rowRevision.valueOf()
      && row.actions.some(action => action.kind === "command" && action.command === "retry" && action.expectedVersion === row.rowRevision);
    if (envelope.family === "run" && envelope.type === "retry" && batchRetry !== undefined) return envelope.target.runId === row.runId
      && envelope.target.expectedVersion.valueOf() === row.rowRevision.valueOf();
    if (envelope.family === "run" && envelope.type === "resolve-workbook-reference-row") {
      const choice = workbookWrites?.section === "workbook-writes" ? workbookWrites.payload.referenceChoices?.find(choice => choice.resolution.state === "available"
        && canonicalJsonStringify(choice.resolution.target) === canonicalJsonStringify(envelope.target)) : undefined;
      const composed = choice?.resolution.state === "available" && choice.resolution.action.kind === "command"
        ? composeCommandRequest(choice.resolution.action, { runId: row.runId, expectedVersion: row.rowRevision }, {
          actorId: envelope.requestedBy, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
          workbookReferenceChoice: choice, workbookReferenceAnswer: envelope.payload }) : undefined;
      return composed?.state === "ready" && canonicalJsonStringify(composed.request) === canonicalJsonStringify(envelope);
    }
    if (envelope.family === "run" && envelope.type === "resolve-workbook-row") {
      const operation = workbookWrites?.section === "workbook-writes" ? workbookWrites.payload.operations.find(operation => operation.resolution.state === "available"
        && canonicalJsonStringify(operation.resolution.target) === canonicalJsonStringify(envelope.target)) : undefined;
      const composed = operation?.resolution.state === "available" && operation.resolution.action.kind === "command"
        ? composeCommandRequest(operation.resolution.action, { runId: row.runId, expectedVersion: row.rowRevision }, {
          actorId: envelope.requestedBy, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
          workbookWrite: operation, workbookAnswer: envelope.payload }) : undefined;
      return composed?.state === "ready" && canonicalJsonStringify(composed.request) === canonicalJsonStringify(envelope);
    }
    if (envelope.family === "failure-resolution") {
      const served = failure?.section === "failure" && failure.payload.state === "available" ? failure.payload.value : undefined;
      return served?.resolution !== undefined && envelope.target.runId === row.runId && envelope.target.failureId === served.failureId
        && envelope.target.expectedVersion === served.resolution.capture.resolution.version
        && served.decision?.options.some(option => option.send.via === "command" && option.send.family === envelope.family && option.send.type === envelope.type) === true;
    }
    if (failure?.section === "failure" && failure.payload.state === "available" && failure.payload.value.recovery !== undefined) {
      const served = failure.payload.value;
      if (envelope.family === "run" && envelope.type === "retry") return envelope.target.runId === row.runId
        && envelope.target.expectedVersion.valueOf() === row.rowRevision.valueOf() && served.recovery?.expectedVersion === row.rowRevision;
      const prepared = correctionCommand?.get(row.runId);
      if (envelope.family === "start" && prepared !== undefined) return prepared.sourceVersion === row.rowRevision
        && prepared.source === served.failureId && canonicalJsonStringify(prepared.envelope) === canonicalJsonStringify(envelope);
    }
    const lookup = gate?.section === "identity-gate" && gate.payload.state === "available" ? gate.payload.value : undefined;
    if (envelope.family === "start" && lookup?.correction !== undefined) {
      const prepared = correctionCommand?.get(row.runId);
      return prepared !== undefined && prepared.sourceVersion === row.rowRevision && lookup.correction.expectedVersion === row.rowRevision
        && prepared.source === lookup.gateRef && canonicalJsonStringify(prepared.envelope) === canonicalJsonStringify(envelope);
    }
    const held = envelope.family === "worker-browser" && envelope.type === "check-parked-write";
    if ((!held && (envelope.family !== "run" || (envelope.type !== "recheck-write" && envelope.type !== "resolve-write-absent" && envelope.type !== "fail-read-back")))
      || parked?.section !== "parked-write") return false;
    const descriptor = parked.payload.actions.find(action => action.kind === "command" && action.command === envelope.type);
    const composed = descriptor?.kind === "command" ? composeCommandRequest(descriptor,
      { runId: row.runId, expectedVersion: row.rowRevision }, { actorId: envelope.requestedBy, source: "run-detail", parkedWrite: parked.payload,
        commandId: envelope.commandId, requestedAt: envelope.requestedAt,
        ...(envelope.type === "recheck-write" ? { transactionId: envelope.payload.transactionId } : {}) }) : undefined;
    return composed?.state === "ready" && canonicalJsonStringify(composed.request) === canonicalJsonStringify(envelope);
  }, [workflowAvailable, matchesGate, gate, parked, failure, correctionCommand, row.runId, row.rowRevision, row.parent, row.actions, workbookWrites, detail, batchRetry]);
  const commandApplies = useCallback((attempt: NonNullable<typeof command>) => attempt.state === "pending" || attempt.state === "uncertain"
    || matchesDecision(attempt.envelope) || (attempt.state === "settled" && attempt.envelope.family === "run" && attempt.envelope.type !== "resolve-workbook-reference-row" && parked === undefined
      && row.rowRevision > attempt.envelope.target.expectedVersion) || (attempt.state === "settled" && attempt.envelope.family === "gate" && detailGate?.state === "resolved"
      && detailGate.nodeId?.valueOf() === attempt.envelope.target.gateId.valueOf()) || (attempt.state === "settled"
      && (sameHeldOccurrence(attempt.envelope, parked?.section === "parked-write" ? parked.payload : undefined)
        || workbookWrites?.section === "workbook-writes" && (workbookWrites.payload.operations.some(operation => operation.resolution.state === "resolved"
          && workbookWriteMatchesReplay(operation, attempt.envelope)) || detail !== undefined && workbookWrites.payload.referenceChoices?.some(choice => workbookReferenceMatchesReplay(choice, attempt.envelope, detail))))), [matchesDecision, detail, detailGate, row.rowRevision, parked, workbookWrites]);
  const commandBlocksDecision = useCallback((attempt: NonNullable<typeof command>) => attempt.state !== "refused"
    && (attempt.state !== "settled" || matchesDecision(attempt.envelope)), [matchesDecision]);
  const currentDecisionMatches = useRef(matchesDecision);
  currentDecisionMatches.current = matchesDecision;
  const currentParkedWrite = useRef<ParkedWriteDetailWire | undefined>(undefined);
  currentParkedWrite.current = parked?.section === "parked-write" ? parked.payload : undefined;
  const currentWorkbookWrites = useRef<readonly WorkbookWrite[]>([]);
  currentWorkbookWrites.current = workbookWrites?.section === "workbook-writes" ? workbookWrites.payload.operations : [];
  const currentReferenceChoices = useRef<readonly WorkbookReferenceChoice[]>([]);
  currentReferenceChoices.current = workbookWrites?.section === "workbook-writes" ? workbookWrites.payload.referenceChoices ?? [] : [];
  const currentDetail = useRef(detail);
  currentDetail.current = detail;
  const currentWorkflowAvailable = useRef(workflowAvailable);
  currentWorkflowAvailable.current = workflowAvailable;
  const send = useCallback(async (envelope: DashboardCommandRequest, replay = false) => {
    const replayDetail = currentDetail.current;
    if (!mounted.current || !currentWorkflowAvailable.current || currentCommandOwner.current !== commandOwner || binding === undefined
      || binding.scope.client !== client || bindingRef.current?.scope !== binding.scope
      || envelope.requestedBy !== binding.scope.actorId
      || envelope.family === "run" && envelope.type === "retry" && bindingRef.current.authority.dayState.day.state !== "loaded") return;
    const retainedChildRetry = envelope.family === "run" && envelope.type === "retry" && replayDetail !== undefined
      && childRetrySourceMatches(replayDetail, envelope.target);
    const retainedBatchRetry = envelope.family === "run" && envelope.type === "retry" && replayDetail?.rowRevision === row.rowRevision
      && batchMemberRetrySourceMatches(row, envelope.target);
    if (replay && envelope.family !== "gate" && !currentDecisionMatches.current(envelope)
      && !retainedChildRetry
      && !retainedBatchRetry
      && !sameHeldOccurrence(envelope, currentParkedWrite.current)
      && !currentWorkbookWrites.current.some(operation => workbookWriteMatchesReplay(operation, envelope))
      && !(replayDetail !== undefined && currentReferenceChoices.current.some(choice => workbookReferenceMatchesReplay(choice, envelope, replayDetail)))) {
      binding.feedback({ kind: "refused", commandId: envelope.commandId, reason: "not-attempted",
        feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})) });
      return;
    }
    setCommand({ owner: commandOwner, envelope, state: "pending" });
    const options = { scope: binding.scope, readback: (input: DashboardCommandRequest, reply: Parameters<typeof verifyShellCommandEffect>[3]) => verifyShellCommandEffect(client, binding.authority.day, input, reply),
      publish: (outcome: CommandOutcome) => {
        if (!mounted.current) return;
        const view = commandAttemptView(outcome);
        setCommand(current => current?.owner !== commandOwner ? current : { owner: commandOwner, envelope,
          state: runCommandState(view),
          feedback: outcome.kind === "confirmed" ? "Decision confirmed" : "feedback" in outcome ? outcome.feedback.text : undefined });
        if (currentCommandOwner.current !== commandOwner) return;
        const currentBinding = bindingRef.current;
        if (currentBinding === undefined) return;
        currentBinding.feedback(outcome);
        if (!runCommandRefreshesDay(view, envelope.type)) return;
        const actedOn = view.view === "landed" ? commandRowRevision(envelope, row.runId) : undefined;
        if (actedOn === undefined) currentBinding.authority.dayState.refresh();
        else rowWait.wait(actedOn, heldRevision.current, () => {
          if (mounted.current && currentCommandOwner.current === commandOwner && bindingRef.current?.scope === binding.scope) binding.authority.dayState.refresh();
        });
      } };
    if (envelope.family === "start" && launch !== undefined) {
      await launch.submit(envelope, binding, correctionCommand?.get(row.runId)?.plan, options.publish);
      return;
    }
    if (replay) await binding.executor.replay(envelope.commandId, options);
    else await binding.executor.execute(envelope, options);
  }, [binding, client, commandOwner, launch, correctionCommand, row, rowWait]);
  const dispatch = useCallback((envelope: DashboardCommandRequest) => {
    commandRef.current = { owner: commandOwner, envelope, state: "pending" };
    void send(envelope);
  }, [commandOwner, send]);
  // A decision needs the admitted day and a panel level with its queue row. While the day is loading, Logs shows a kept,
  // display-only row, and the stream delivers a panel before the day it came with. A panel ahead of the queue row is
  // shown, but every answer is checked against the row's revision. In either case no answer is offered, and a
  // confirmation opened earlier sends nothing.
  const answerable = workflowAvailable && value.state === "loaded" && value.snapshot?.detail.rowRevision.valueOf() === row.rowRevision.valueOf()
    && binding?.authority.dayState.day.state === "loaded";
  const currentAnswerable = useRef(answerable);
  currentAnswerable.current = answerable;
  const dispatchIfDecisionCurrent = useRef<(envelope: DashboardCommandRequest) => void>(() => undefined);
  dispatchIfDecisionCurrent.current = (envelope: DashboardCommandRequest) => {
    if (mounted.current && currentCommandOwner.current === commandOwner && answerable && matchesDecision(envelope)
      && (!(envelope.family === "run" && envelope.type === "retry") || bindingRef.current?.authority.dayState.day.state === "loaded")
      && !(commandRef.current?.owner === commandOwner && commandBlocksDecision(commandRef.current))) {
      dispatch(envelope);
      return;
    }
    bindingRef.current?.feedback({ kind: "refused", commandId: envelope.commandId, reason: "not-attempted",
      feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})) });
  };
  const onChildRetry = useCallback(() => {
    if (value.state !== "loaded" || binding === undefined || detail?.childRetry?.kind !== "command") return;
    const composed = composeCommandRequest(detail.childRetry, { runId: row.runId, expectedVersion: row.rowRevision }, {
      actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now(), childRetry: detail.childRetry });
    if (composed.state === "ready") dispatchIfDecisionCurrent.current(DashboardCommandRequestSchema.parse(composed.request));
  }, [value.state, binding, detail, row.runId, row.rowRevision]);
  const onBatchMemberRetry = useCallback(() => {
    if (value.state !== "loaded" || binding === undefined || batchRetry === undefined) return;
    const composed = composeCommandRequest(batchRetry, { runId: row.runId, expectedVersion: row.rowRevision }, {
      actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now(), batchMemberRetry: row });
    if (composed.state === "ready") dispatchIfDecisionCurrent.current(DashboardCommandRequestSchema.parse(composed.request));
  }, [value.state, binding, batchRetry, row]);
  const preparingCorrection = useRef(false);
  /** The served option this answer names, or undefined when the decision no longer serves it. */
  const servedOption = (decision: Readonly<{ options: readonly DecisionOptionWire[] }> | undefined, option: DecisionOptionWire) => decision?.options.find(candidate => candidate.id === option.id);
  const onDecision = useCallback((id: string, picked: DecisionOptionWire, answer: LogDecisionAnswer) => {
    if (!currentAnswerable.current || value.state !== "loaded" || value.snapshot === undefined || binding === undefined || (commandRef.current?.owner === commandOwner && commandBlocksDecision(commandRef.current))) return;
    const workbooks = value.snapshot.sections.find(section => section.section === "workbook-writes");
    const reference = workbooks?.section === "workbook-writes" ? workbooks.payload.referenceChoices?.find(choice => workbookReferenceChoiceId(choice) === id) : undefined;
    if (reference !== undefined) {
      const choice = reference.resolution;
      const option = choice.state === "available" ? servedOption(choice.decision, picked) : undefined;
      const named = option === undefined ? undefined : answeredRow(option, answer);
      const candidate = choice.state === "available" ? choice.candidates.find(candidate => candidate.sheetId === named?.sheetId && candidate.rowId === named?.rowId
        && (candidate.referenceDigest === undefined || named?.id === `${candidate.referenceDigest}/${candidate.sheetId}/${candidate.rowId}`)) : undefined;
      if (choice.state !== "available" || choice.action.kind !== "command" || option === undefined || option.send.via !== "action" || option.send.actionKey !== choice.action.key
        || !decisionAnswerValid(option, answer) || candidate === undefined) return;
      const composed = composeCommandRequest(choice.action, { runId: row.runId, expectedVersion: row.rowRevision }, {
        actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now(), workbookReferenceChoice: reference,
        workbookReferenceAnswer: { sheetId: candidate.sheetId, rowId: candidate.rowId,
          ...(candidate.referenceDigest === undefined || candidate.workbookVersion === undefined ? {}
            : { referenceDigest: candidate.referenceDigest, workbookVersion: candidate.workbookVersion }) } });
      if (composed.state === "ready") dispatchIfDecisionCurrent.current(DashboardCommandRequestSchema.parse(composed.request));
      return;
    }
    const operation = workbooks?.section === "workbook-writes" ? workbooks.payload.operations.find(operation => operation.native.eventId === id) : undefined;
    if (operation !== undefined) {
      const choice = operation.resolution;
      const option = choice.state === "available" ? servedOption(choice.decision, picked) : undefined;
      const named = option === undefined ? undefined : answeredRow(option, answer);
      const candidate = choice.state === "available" ? choice.candidates.find(candidate => candidate.sheetId === named?.sheetId && candidate.rowId === named?.rowId) : undefined;
      if (choice.state !== "available" || choice.action.kind !== "command" || option === undefined || option.send.via !== "action" || option.send.actionKey !== choice.action.key
        || !decisionAnswerValid(option, answer) || candidate === undefined || confirm === undefined) return;
      const composed = composeCommandRequest(choice.action, { runId: row.runId, expectedVersion: row.rowRevision }, {
        actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now(), workbookWrite: operation,
        workbookAnswer: { sheetId: candidate.sheetId, rowId: candidate.rowId } });
      if (composed.state !== "ready") return;
      const envelope = DashboardCommandRequestSchema.parse(composed.request);
      confirm({ action: choice.action, target: { runId: row.runId, expectedVersion: row.rowRevision }, subject: row.title,
        traceId: String(row.traceId), workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId,
        requestedAt: envelope.requestedAt, triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null },
        () => dispatchIfDecisionCurrent.current(envelope));
      return;
    }
    const failed = value.snapshot.sections.find(section => section.section === "failure");
    if (failed?.section === "failure" && failed.payload.state === "available" && failed.payload.value.failureId === id) {
      const served = failed.payload.value;
      const recovery = served.recovery;
      const option = servedOption(served.decision, picked);
      if (option?.send.via === "command") {
        const resolution = served.resolution;
        if (option.send.family !== "failure-resolution" || option.send.type !== "annotate-failure" || resolution === undefined
          || !decisionAnswerValid(option, answer)) return;
        dispatchIfDecisionCurrent.current(DashboardCommandRequestSchema.parse({ family: "failure-resolution", type: "annotate-failure", commandId: crypto.randomUUID(),
          requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "run-detail",
          target: { runId: row.runId, failureId: served.failureId, expectedVersion: resolution.capture.resolution.version },
          payload: { action: "resolve" } }));
        return;
      }
      if (recovery === undefined || option === undefined || !decisionAnswerValid(option, answer)
        || recovery.expectedVersion !== row.rowRevision || confirm === undefined) return;
      const retry = recovery.retry;
      if (retry.kind !== "command") return;
      const showConfirm = (envelope: DashboardCommandRequest, entering: boolean) => {
        confirm({ action: { ...retry,
          ...(entering ? { label: recovery.correction.actionLabel, confirm: recovery.confirm } : {}) },
          target: { runId: row.runId, expectedVersion: row.rowRevision }, subject: row.title, traceId: String(row.traceId),
          workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
          triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null },
          () => dispatchIfDecisionCurrent.current(envelope));
      };
      if (option.send.via === "action" && option.send.actionKey === retry.key) {
        const envelope = DashboardCommandRequestSchema.parse({ family: "run", type: "retry", commandId: crypto.randomUUID(), requestedAt: binding.authority.now(),
          requestedBy: binding.scope.actorId, source: "run-detail", target: { runId: row.runId, expectedVersion: row.rowRevision } });
        showConfirm(envelope, false);
      } else if (option.send.via === "start-plan" && launch !== undefined && !preparingCorrection.current) {
        preparingCorrection.current = true;
        void launch.preview({ ...recovery.request, submissions: [{ [recovery.correction.inputField]: answer.text?.trim() }] }).then(plan => {
          if (currentCommandOwner.current !== commandOwner) return;
          const envelope = DashboardCommandRequestSchema.parse({ ...launch.prepareFinal(plan), source: "run-detail" });
          correctionCommand?.set(row.runId, { envelope, sourceVersion: row.rowRevision, source: served.failureId, plan });
          if (currentAnswerable.current && currentDecisionMatches.current(envelope)) showConfirm(envelope, true);
        }).catch(() => {
          if (currentCommandOwner.current !== commandOwner) return;
          binding.feedback({ kind: "refused", commandId: crypto.randomUUID(), reason: "not-attempted",
            feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})) });
        }).finally(() => { preparingCorrection.current = false; });
      }
      return;
    }
    const write = value.snapshot.sections.find(section => section.section === "parked-write");
    if (write?.section === "parked-write" && write.payload.writeIntentId === id) {
      const option = servedOption(write.payload.decision, picked);
      if (option === undefined || !decisionAnswerValid(option, answer)) return;
      const key = option.send.via === "action" ? option.send.actionKey : undefined;
      const descriptor = write.payload.actions.find(candidate => candidate.key === key);
      if (descriptor?.kind !== "command" || descriptor.confirm === undefined || confirm === undefined) return;
      const composed = composeCommandRequest(descriptor, { runId: row.runId, expectedVersion: row.rowRevision },
        { actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now(), parkedWrite: write.payload,
          ...(descriptor.command === "recheck-write" && write.payload.acceptsTransactionId && option.input?.kind === "text"
            ? { transactionId: answer.text?.trim() } : {}) });
      if (composed.state !== "ready") return;
      const envelope = DashboardCommandRequestSchema.parse(composed.request);
      confirm({ action: descriptor, target: { runId: row.runId, expectedVersion: row.rowRevision }, subject: row.title,
        traceId: String(row.traceId), workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId,
        requestedAt: envelope.requestedAt, triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null },
        () => dispatchIfDecisionCurrent.current(envelope));
      return;
    }
    const armGate = value.snapshot.detail.gate;
    if (armGate.state === "open" && armGate.gateId === id && armGate.decision !== undefined) {
      const option = servedOption(armGate.decision, picked);
      if (option === undefined || option.send.via !== "gate-arm" || !decisionAnswerValid(option, answer)) return;
      const rowId = answeredRow(option, answer)?.id;
      const target = { runId: row.runId, gateId: option.send.gateNodeId, expectedVersion: option.send.expectedVersion };
      const envelope = DashboardCommandRequestSchema.parse({ family: "gate", type: "answer-gate-arm", commandId: crypto.randomUUID(),
        requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "run-detail", target,
        payload: { arm: option.send.arm, ...(rowId === undefined ? {} : { rowId }) } });
      if (option.confirm === undefined) { dispatch(envelope); return; }
      if (confirm === undefined) return;
      confirm({ action: { kind: "command", key: option.id, label: option.label, intent: option.confirm.tone === "destructive" ? "destructive" : "primary", placement: ["review"],
        command: "resolve-gate", expectedVersion: option.send.expectedVersion, resolution: "approved", confirm: option.confirm },
        target: { runId: row.runId, expectedVersion: option.send.expectedVersion }, subject: row.title, traceId: String(row.traceId),
        workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
        triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null }, () => dispatchIfDecisionCurrent.current(envelope));
      return;
    }
    const section = value.snapshot.sections.find(section => section.section === "identity-gate");
    if (section?.section !== "identity-gate" || section.payload.state !== "available" || section.payload.value.gateRef !== id) return;
    const gate = section.payload.value, openGate = value.snapshot.detail.gate;
    if (!gateOpen(value.snapshot.detail) || openGate.state !== "open") return;
    const option = servedOption(gate.decision, picked);
    if (option === undefined || option.send.via !== "action" || !decisionAnswerValid(option, answer)) return;
    const key = option.send.actionKey;
    const descriptor = gate.actions.find(candidate => candidate.key === key);
    if (descriptor?.kind !== "command") return;
    const typed = option.input?.kind === "candidate" && answer.typed !== undefined ? lookupTyped(option.input.table, answer.typed) : undefined;
    if (typed !== undefined) {
      // A typed Employee ID is looked up by a run that replaces this one; it never answers the gate.
      const correction = gate.correction;
      if (correction === undefined || correction.expectedVersion !== row.rowRevision || launch === undefined || confirm === undefined || preparingCorrection.current) return;
      preparingCorrection.current = true;
      void launch.preview({ ...correction.request, submissions: [{ [correction.inputField]: typed }] }).then(plan => {
        if (currentCommandOwner.current !== commandOwner) return;
        const envelope = DashboardCommandRequestSchema.parse({ ...launch.prepareFinal(plan), source: "run-detail" });
        correctionCommand?.set(row.runId, { envelope, sourceVersion: row.rowRevision, source: gate.gateRef, plan });
        if (!currentAnswerable.current || !currentDecisionMatches.current(envelope)) return;
        confirm({ action: { ...descriptor, label: correction.confirm.confirmLabel, confirm: correction.confirm }, target: { runId: row.runId, expectedVersion: row.rowRevision },
          subject: row.title, traceId: String(row.traceId), workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId,
          requestedAt: envelope.requestedAt, triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null },
          () => dispatchIfDecisionCurrent.current(envelope));
      }).catch(() => {
        if (currentCommandOwner.current !== commandOwner) return;
        binding.feedback({ kind: "refused", commandId: crypto.randomUUID(), reason: "not-attempted",
          feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_REFUSED", {})) });
      }).finally(() => { preparingCorrection.current = false; });
      return;
    }
    const optionRef = answeredRow(option, answer)?.id;
    const composed = composeCommandRequest(descriptor, { runId: row.runId, expectedVersion: gate.expectedVersion }, { actorId: binding.scope.actorId, source: "run-detail",
      requestedAt: binding.authority.now(), gate: section.payload, gateId: openGate.nodeId,
      ...(optionRef !== undefined ? { gateAnswer: { decision: "approved", optionRef } } : {}) });
    if (composed.state !== "ready") return;
    const envelope = DashboardCommandRequestSchema.parse(composed.request);
    if (descriptor.confirm === undefined) { dispatch(envelope); return; }
    if (confirm === undefined) return;
    confirm({ action: descriptor, target: { runId: row.runId, expectedVersion: gate.expectedVersion }, subject: row.title, traceId: String(row.traceId),
      workflowLabel: selection.workflowLabel, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
      triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null }, () => dispatchIfDecisionCurrent.current(envelope));
  }, [value, binding, commandOwner, row, selection.workflowLabel, dispatch, commandBlocksDecision, confirm, launch, correctionCommand]);
  const onUcpathDecision = useCallback((decision: UcpathFoundDecision) => {
    if (decision.kind !== "check-again" || parked?.section !== "parked-write" || parked.payload.ucpathFindings === undefined
      || decision.transactionNumber !== undefined && !parked.payload.acceptsTransactionId) return;
    const wanted = decision.transactionNumber === undefined ? "check-again" : "saved";
    const option = parked.payload.decision?.options.find(candidate => candidate.id === wanted);
    if (option !== undefined) onDecision(parked.payload.writeIntentId, option,
      decision.transactionNumber === undefined ? {} : { text: decision.transactionNumber });
  }, [parked, onDecision]);
  const newest = binding?.executor.retainedAttempts().findLast(attempt => {
    const request = attempt.request;
    if ("targets" in request || request.requestedBy !== binding.scope.actorId || attempt.scope.client !== binding.scope.client
      || attempt.scope.authority !== binding.scope.authority || attempt.scope.dayRequest !== binding.scope.dayRequest) return false;
    if (request.family === "start") return correctionCommand?.get(row.runId)?.envelope.commandId === request.commandId;
    return (request.family === "gate" || (request.family === "worker-browser" && request.type === "check-parked-write")
      || (request.family === "run" && ["recheck-write", "resolve-write-absent", "fail-read-back", "retry", "resolve-workbook-row", "resolve-workbook-reference-row"].includes(request.type)))
      && request.target.runId === row.runId;
  });
  const retained = newest !== undefined && !("targets" in newest.request) && (newest.request.family === "gate" || newest.request.family === "run" || newest.request.family === "start"
    || newest.request.family === "worker-browser" && newest.request.type === "check-parked-write") && (attemptUnresolved(newest)
    || (newest.outcome !== undefined && (commandAttemptView(newest).view !== "landed" || newest.request.family === "start") && matchesDecision(newest.request))) ? newest : undefined;
  const retainedEnvelope = retained !== undefined && !("targets" in retained.request) && (retained.request.family === "gate" || retained.request.family === "run" || retained.request.family === "start"
    || retained.request.family === "worker-browser" && retained.request.type === "check-parked-write") ? retained.request : undefined;
  const retainedState = retained === undefined ? undefined : runCommandState(commandAttemptView(retained));
  const retainedFeedback = retained?.outcome !== undefined && "feedback" in retained.outcome ? retained.outcome.feedback.text : undefined;
  const retainedCommand = useMemo<typeof command>(() => retainedEnvelope === undefined || retainedState === undefined ? undefined
    : { owner: commandOwner, envelope: retainedEnvelope, state: retainedState, feedback: retainedFeedback },
  [commandOwner, retainedEnvelope, retainedState, retainedFeedback]);
  const sampleRefusedId = newest?.outcome?.kind === "refused" && newest.outcome.feedback.code === "SAMPLE_RUN_REFUSED" ? newest.request.commandId : undefined;
  const visibleCommand = command?.owner === commandOwner && command !== undefined && commandApplies(command)
    && (command.state !== "refused" || newest === undefined || newest.request.commandId === command.envelope.commandId) ? command : retainedCommand;
  const currentCommand = visibleCommand?.envelope.commandId === sampleRefusedId ? undefined : visibleCommand;
  const replayEnvelope = workflowAvailable && currentCommand?.state === "uncertain" ? currentCommand.envelope : undefined;
  const replay = useCallback(() => { if (replayEnvelope !== undefined) void send(replayEnvelope, true); }, [replayEnvelope, send]);
  return { ...value, onDecision: answerable && binding !== undefined && (currentCommand === undefined || !commandBlocksDecision(currentCommand)) ? onDecision : undefined,
    onChildRetry: answerable && binding?.authority.dayState.day.state === "loaded" && detail?.childRetry !== undefined
      && (currentCommand === undefined || !commandBlocksDecision(currentCommand)) ? onChildRetry : undefined,
    onBatchMemberRetry: answerable && binding?.authority.dayState.day.state === "loaded" && batchRetry !== undefined
      && (currentCommand === undefined || !commandBlocksDecision(currentCommand)) ? onBatchMemberRetry : undefined,
    onUcpathDecision: answerable && binding !== undefined && parked?.section === "parked-write"
      && parked.payload.actions.some(action => action.kind === "command" && action.command === "check-parked-write")
      && (currentCommand === undefined || !commandBlocksDecision(currentCommand)) ? onUcpathDecision : undefined,
    command: currentCommand, replay: replayEnvelope === undefined || replayEnvelope.family === "run" && replayEnvelope.type === "retry" && binding?.authority.dayState.day.state !== "loaded" ? undefined : replay };
}
