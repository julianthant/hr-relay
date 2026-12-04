import type { RunPanel } from "../../models/dashboard/subscription.js";
import type { NativeRunEventWire, IdentityGateDetailWire, ParkedWriteDetailWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { runTimelineOwnerResolver } from "../../rules/runs/run-timeline-owner.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../client/index.js";
import { appendLogPage, logRowsOf, type NotePage } from "../surfaces/run-detail/logs-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { projectFailureDisplay } from "../../models/dashboard/failure-display.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { formatDuration, formatTimeWithSeconds } from "../lib/date-format.js";
import { identityCeremonyFor } from "../surfaces/run-detail/identity/identity-ceremony.js";
import { failureCardFacts } from "../surfaces/run-detail/logs/log-decision-model.js";
import type { LogEntry, LogScreenshot, LogStep } from "../surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../surfaces/run-detail/logs/log-timeline-model.js";
import { REPLACED_READING, typedValuesEntry, usesTypedEntry } from "../surfaces/run-detail/logs/typed-values-model.js";
import { ucpathFoundPresentation, type UcpathFoundPresentation } from "../surfaces/run-detail/logs/ucpath-found-model.js";
import { workbookReferenceChoiceId, workbookReferenceLogDecision, workbookReferenceTimelineEvent, workbookWriteLogStep } from "../surfaces/run-detail/logs/workbook-write-model.js";
import { createKeptResults } from "./async-resource.js";
import { plainStepLabel } from "./log-display.js";
import {
  cancelledEnding, entryWithSystem, failureScreenshotReason, heldSteps, noScreenshotLine, reasoned, runDecisionStep, systemName,
  timelineState, writeStateNote,
} from "./run-log-notes.js";
import type { RunWiringState } from "./run-wiring-adapter.js";

export class RunLogIdentityError extends Error {
  readonly code = "LOGS_IDENTITY_REFUSED";
}

/** The run moved past the selected row while it was read; its logs are still the selected run's to show. */
class RunLogSelectionBehindError extends RunLogIdentityError {
  override name = "RunLogSelectionBehindError";
  constructor(readonly snapshot: RunLogSnapshot) { super("RUN_DETAIL_REVISION_AHEAD"); }
}

function requireNative(value: NativeRunEventWire | undefined): NativeRunEventWire {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

function requireOrder(value: number | undefined): number {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

/** The timeline event the identity review takes the place of: the gate opening at the review's log position. */
function gateTimelineOwner(detail: RunDetailWire, gate: IdentityGateDetailWire): RunDetailWire["timeline"]["events"][number] | undefined {
  return gate.order === undefined ? undefined : detail.timeline.events.find(event => event.native?.order === gate.order);
}

export function sameHeldOccurrence(envelope: DashboardCommandRequest, write: ParkedWriteDetailWire | undefined): boolean {
  if (envelope.family !== "worker-browser" || envelope.type !== "check-parked-write" || write === undefined) return false;
  const target = envelope.target;
  const action = write.actions.find(action => action.kind === "command" && action.command === "recheck-write");
  return action?.kind === "command" && action.writeTarget !== undefined && target.runId === write.runId
    && target.runVersion === action.expectedVersion && target.runAttempt === write.runAttempt
    && target.traceId === write.native?.traceId && target.nodeId === write.native.nodeId
    && target.writeIntentId === write.writeIntentId && target.intentGeneration === write.generation
    && target.writeAttemptId === action.writeTarget.writeAttemptId && target.bindingProofDigest === action.writeTarget.bindingProofDigest
    && target.occurrenceKeyDigest === action.writeTarget.occurrenceKeyDigest;
}

type RunReads = Pick<DashboardClient, "runDetail" | "runSection">;
/** What a panel is checked against: the queue row's identity and revision. */
export type RowIdentity = Pick<LogSelection["row"], "runId" | "attempt" | "traceId" | "workflowId" | "rowRevision">;
export interface RunLogSnapshot {
  readonly detail: RunDetailWire;
  readonly logs: NotePage;
  readonly sections: readonly RunDetailSectionResponse[];
  readonly unavailableEvidence: readonly string[];
}

/** The sections a run panel carries beside its detail and logs, each only when the detail declares it. */
const PANEL_SECTIONS: readonly string[] = ["captures", "identity-gate", "parked-write", "failure", "workbook-writes"];

export async function readRunLogs(client: RunReads, selection: LogSelection, signal: AbortSignal): Promise<RunLogSnapshot> {
  const { row } = selection;
  // The first log page is requested with the detail; the detail's identity and capability checks still gate its use.
  const firstPage = client.runSection(row.runId, "logs", undefined, signal).catch((error: unknown) => ({ error }));
  const detail = await client.runDetail(row.runId, signal);
  if (detail.runId !== row.runId || detail.rowRevision < row.rowRevision || detail.header.traceId !== row.traceId
    || detail.header.attempt !== row.attempt || detail.header.workflowId !== row.workflowId) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
  signal.throwIfAborted();
  if (!detail.availableSections.includes("logs")) throw new RunLogIdentityError("RUN_LOGS_UNAVAILABLE");
  const section = await firstPage;
  if ("error" in section) throw section.error;
  if (section.section !== "logs" || section.payload.runId !== row.runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  let logs = section.payload;
  logRowsOf(logs, "initial");
  const cursors = new Set<string>();
  while (logs.nextCursor.state === "present") {
    signal.throwIfAborted();
    const cursor = logs.nextCursor.value;
    if (cursors.has(cursor)) throw new RunLogIdentityError("RUN_LOG_CURSOR_REPEATED");
    cursors.add(cursor);
    const next = await client.runSection(row.runId, "logs", cursor, signal);
    if (next.section !== "logs") throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
    logs = appendLogPage(logs, cursor, next.payload);
  }
  const unavailableEvidence = checkRunPanelLogs(row, detail, logs);
  signal.throwIfAborted();
  const sections = await Promise.all(detail.availableSections.filter(name => PANEL_SECTIONS.includes(name)
    && (name !== "captures" || detail.captures?.state === "available"))
    .map(name => client.runSection(row.runId, name, undefined, signal)));
  const snapshot = checkRunPanelSections(row, detail, logs, sections, unavailableEvidence);
  if (detail.rowRevision > row.rowRevision) throw new RunLogSelectionBehindError(snapshot);
  return snapshot;
}

/** The checks a panel's detail and log must pass against the selected row, before its sections are looked at. */
function checkRunPanelLogs(row: RowIdentity, detail: RunDetailWire, logs: NotePage): string[] {
  if (detail.captures !== undefined && detail.captures.state !== "error" && ((detail.captures.state === "available") !== detail.availableSections.includes("captures"))) throw new RunLogIdentityError("RUN_CAPTURE_CAPABILITY_MISMATCH");
  if (logRowsOf(logs, "identity").some(log => log.kind !== "note" && (log.attempt > row.attempt || log.traceId !== row.traceId))) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
  const unavailableEvidence: string[] = [];
  if (detail.captures?.state === "error") unavailableEvidence.push("Captures unavailable");
  return unavailableEvidence;
}

/** The checks each section must pass against the detail and the selected row; returns the validated panel. */
function checkRunPanelSections(row: RowIdentity, detail: RunDetailWire, logs: NotePage, sections: readonly RunDetailSectionResponse[], unavailableEvidence: string[]): RunLogSnapshot {
  for (const section of sections) {
    if (section.section === "workbook-writes" && section.payload.runId !== row.runId) throw new RunLogIdentityError("RUN_WORKBOOK_IDENTITY_MISMATCH");
    if (section.section === "workbook-writes" && section.payload.referenceChoices?.some(choice => choice.resolution.state === "available"
      && (choice.resolution.target.expectedVersion.valueOf() !== detail.rowRevision.valueOf() || detail.gate.state !== "open"
        || detail.gate.nodeId?.valueOf() !== choice.resolution.target.gateId.valueOf()))) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
    if (section.section === "captures" && (detail.captures?.state !== "available"
      || detail.captures.artifactCount !== section.payload.artifacts.length)) throw new RunLogIdentityError("RUN_CAPTURE_CAPABILITY_MISMATCH");
    if (section.section === "identity-gate" && section.payload.state === "available"
      && (section.payload.value.expectedVersion !== detail.rowRevision || detail.gate.state !== "open")) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
    if (section.section === "failure" && section.payload.state === "available" && (section.payload.value.attempt !== row.attempt
      || section.payload.value.traceId !== row.traceId || section.payload.value.workflowId !== row.workflowId
      || (section.payload.value.recovery !== undefined && section.payload.value.recovery.expectedVersion !== detail.rowRevision))) throw new RunLogIdentityError("RUN_FAILURE_IDENTITY_MISMATCH");
    if (section.section === "parked-write" && section.payload.runAttempt !== row.attempt) throw new RunLogIdentityError("RUN_WRITE_IDENTITY_MISMATCH");
  }
  if (sections.some(section => section.section === "identity-gate" && section.payload.state === "available") && detail.gate.state === "open" && detail.gate.nodeId === undefined) {
    unavailableEvidence.push("Identity decision join not supplied");
  }
  const snapshot: RunLogSnapshot = { detail, logs, sections, unavailableEvidence };
  validateRunLogSnapshot(snapshot);
  return snapshot;
}

/** How many runs' loaded logs a page keeps; the least recently used is dropped first. */
export const KEPT_RUN_LOGS_LIMIT = 20;

/** The authority a kept snapshot was read under: a sign-in, profile or actor change discards everything kept. */
export interface RunLogAuthority { readonly epoch: object | undefined; readonly actorId: string | undefined }
const keptRunLogs = createKeptResults<RunLogSnapshot>(KEPT_RUN_LOGS_LIMIT);

export function keepRunLogs(client: object, authority: RunLogAuthority, snapshot: RunLogSnapshot): void {
  keptRunLogs.keep(client, [authority.epoch, authority.actorId], snapshot.detail.runId, { value: snapshot, at: snapshot.detail.rowRevision });
}

/** The last loaded logs of this exact run under this authority, shown while the fresh read runs. Display only:
 * it stays `loading`, so no decision reads it, and every visit reads the run again. */
export function keptRunLogsState(client: object, authority: RunLogAuthority, row: RowIdentity): RunWiringState | undefined {
  const snapshot = keptRunLogs.get(client, [authority.epoch, authority.actorId], row.runId)?.value;
  if (snapshot === undefined) return undefined;
  const { detail } = snapshot;
  const same = detail.header.traceId === row.traceId && detail.header.attempt === row.attempt && detail.header.workflowId === row.workflowId;
  if (!same) return undefined;
  return { state: "loading", snapshot };
}

function validateRunLogSnapshot(snapshot: RunLogSnapshot) {
  const { detail, logs } = snapshot;
  if (logs.runId !== detail.runId) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISMATCH");
  const native = (value: NativeRunEventWire | undefined): NativeRunEventWire => {
    if (value === undefined || value.runId !== detail.runId || value.traceId !== detail.header.traceId
      || value.attempt > detail.header.attempt) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISMATCH");
    return value;
  };
  const rows = logRowsOf(logs, "native-identity");
  const rowIds = new Set(rows.map(row => row.logId));
  const eventIds = new Set<string>();
  const orders = new Set<number>();
  for (const row of rows) {
    const identity = native(row.native);
    if (identity.spanPath === undefined) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
    if (eventIds.has(identity.eventId) || orders.has(identity.order)) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_DUPLICATE");
    eventIds.add(identity.eventId); orders.add(identity.order);
    if (row.kind === "note") {
      if (row.note.runId !== detail.runId) throw new RunLogIdentityError("RUN_LOG_NOTE_IDENTITY_MISMATCH");
      if (row.note.native === undefined || canonicalJsonStringify(row.note.native) !== canonicalJsonStringify(identity)) throw new RunLogIdentityError("RUN_LOG_NOTE_IDENTITY_MISMATCH");
    } else if (row.attempt !== identity.attempt || row.traceId !== identity.traceId
      || row.spanPath !== identity.spanPath || row.producer.nodeId !== identity.nodeId) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
  }
  if (rowIds.size !== rows.length) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_DUPLICATE");
  const retainedWorkflow = detail.header.workflowUnavailable === true;
  if (detail.timeline.steps === undefined && !retainedWorkflow) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISSING");
  const categories = detail.timeline.steps ?? [];
  const resolveOwner = runTimelineOwnerResolver(categories);
  const categoryOf = (nodeId: string | undefined) => {
    const owner = resolveOwner(nodeId);
    return owner.kind === "owned" ? owner.step : undefined;
  };
  const keys = new Set<string>();
  for (const category of categories) {
    if (category.key === undefined || keys.has(category.key)) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISMATCH");
    keys.add(category.key);
    for (const member of category.members) {
      if (member.nodeId === undefined || member.categoryKey !== category.key) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
      for (const nodeId of [member.nodeId, ...member.additionalNodeIds ?? []]) {
        if (categoryOf(nodeId) !== category) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
      }
    }
  }
  for (const event of detail.timeline.events) {
    const identity = native(event.native);
    if (identity.nodeId === undefined || event.categoryKey !== categoryOf(identity.nodeId)?.key
      || event.categoryKey === undefined && !retainedWorkflow || eventIds.has(identity.eventId) || orders.has(identity.order)) throw new RunLogIdentityError("RUN_LOG_TIMELINE_IDENTITY_MISMATCH");
    eventIds.add(identity.eventId); orders.add(identity.order);
  }
  const missingCategory = (nodeId: string | undefined) => !retainedWorkflow && nodeId !== undefined && categoryOf(nodeId) === undefined;
  for (const row of rows) if (missingCategory(row.native?.nodeId)) throw new RunLogIdentityError("RUN_LOG_NODE_CATEGORY_MISSING");
  for (const section of snapshot.sections) {
    if (section.section === "workbook-writes") {
      for (const operation of section.payload.operations) {
        const identity = native(operation.native);
        if (eventIds.has(identity.eventId) || orders.has(identity.order)) throw new RunLogIdentityError("RUN_LOG_DECISION_IDENTITY_DUPLICATE");
        eventIds.add(identity.eventId); orders.add(identity.order);
      }
      if (section.payload.runId !== detail.runId) throw new RunLogIdentityError("RUN_WORKBOOK_IDENTITY_MISMATCH");
      for (const choice of section.payload.referenceChoices ?? []) {
        const identity = native(choice.native);
        const timelineOwner = workbookReferenceTimelineEvent(choice, detail);
        if (identity.spanPath !== detail.header.traceId || missingCategory(identity.nodeId)) throw new RunLogIdentityError("RUN_LOG_REFERENCE_IDENTITY_MISMATCH");
        if (timelineOwner === undefined) {
          if (eventIds.has(identity.eventId) || orders.has(identity.order)) throw new RunLogIdentityError("RUN_LOG_DECISION_IDENTITY_DUPLICATE");
          eventIds.add(identity.eventId); orders.add(identity.order);
        }
        if (choice.resolution.state === "available" && (timelineOwner?.native?.nodeId?.valueOf() !== choice.resolution.target.gateId.valueOf()
          || identity.attempt !== detail.header.attempt || choice.resolution.target.expectedVersion.valueOf() !== detail.rowRevision.valueOf()
          || detail.gate.state !== "open" || detail.gate.nodeId?.valueOf() !== choice.resolution.target.gateId.valueOf()
          || timelineOwner.state !== "blocked" || timelineOwner.at !== detail.gate.openedAt)) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
      }
      continue;
    }
    if (section.section === "identity-gate" && section.payload.state === "available") {
      const gate = section.payload.value, owner = gateTimelineOwner(detail, gate);
      if (gate.runId !== detail.runId || owner !== undefined && (detail.gate.state !== "open" || owner.native?.nodeId !== detail.gate.nodeId)) {
        throw new RunLogIdentityError("RUN_LOG_GATE_IDENTITY_MISMATCH");
      }
      if (owner === undefined) {
        const order = requireOrder(gate.order);
        if (orders.has(order)) throw new RunLogIdentityError("RUN_LOG_DECISION_IDENTITY_DUPLICATE");
        orders.add(order);
      }
      continue;
    }
    const identity = section.section === "parked-write" ? native(section.payload.native)
      : section.section === "failure" && section.payload.state === "available" ? native(section.payload.value.native) : undefined;
    if (identity === undefined) continue;
    if (detail.timeline.events.some(event => event.native?.eventId === identity.eventId)
      || eventIds.has(identity.eventId) || orders.has(identity.order)) throw new RunLogIdentityError("RUN_LOG_DECISION_IDENTITY_DUPLICATE");
    eventIds.add(identity.eventId); orders.add(identity.order);
    if (missingCategory(identity.nodeId)) throw new RunLogIdentityError("RUN_LOG_NODE_CATEGORY_MISSING");
    if (section.section === "parked-write" && (section.payload.runId !== identity.runId
      || section.payload.runAttempt !== identity.attempt || identity.nodeId === undefined)) throw new RunLogIdentityError("RUN_LOG_WRITE_IDENTITY_MISMATCH");
    if (section.section === "failure" && section.payload.state === "available"
      && (section.payload.value.runId !== identity.runId || section.payload.value.attempt !== identity.attempt
        || section.payload.value.nodeId !== identity.nodeId)) throw new RunLogIdentityError("RUN_LOG_FAILURE_IDENTITY_MISMATCH");
  }
  return { categories, categoryOf };
}

/** The composite the stream carried for this run, held to the checks `readRunLogs` makes: detail against the row,
 * log rows against the row, each section against the detail. A panel read after the row is ahead of it, and is shown. */
export function runPanelSnapshot(row: RowIdentity, panel: Extract<RunPanel, { state: "available" }>): RunLogSnapshot {
  const { detail, logs, sections } = panel;
  if (detail.runId !== row.runId || detail.header.traceId !== row.traceId
    || detail.header.attempt !== row.attempt || detail.header.workflowId !== row.workflowId) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
  if (!detail.availableSections.includes("logs")) throw new RunLogIdentityError("RUN_LOGS_UNAVAILABLE");
  if (logs.runId !== row.runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  logRowsOf(logs, "initial");
  // The per-request reads asked for each declared section by name and checked its owner; the stream must carry exactly those.
  const declared = detail.availableSections.filter(name => PANEL_SECTIONS.includes(name) && (name !== "captures" || detail.captures?.state === "available"));
  const carried = new Set(sections.map(section => section.section));
  if (carried.size !== sections.length || carried.size !== declared.length || declared.some(name => !carried.has(name))) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  for (const { payload } of sections) {
    const owner = "runId" in payload ? payload.runId : "state" in payload && payload.state === "available" && "runId" in payload.value ? payload.value.runId : undefined;
    if (owner !== undefined && owner !== row.runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  }
  return checkRunPanelSections(row, detail, logs, sections, checkRunPanelLogs(row, detail, logs));
}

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
          ...(failure.writeState === "not-attempted" ? { footer: writeStateNote(failure.writeState) } : { caution: writeStateNote(failure.writeState) }),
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
  const { grouped, named } = groupProjectedSteps(steps, order, node, groupable, categoryOf);
  const timeline: LogTimelineStage[] = categories.map(category => {
    const first = grouped.find(step => categoryOf(node.get(step.id)) === category);
    const stageSystem = systemName(category.system);
    if (category.key === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISSING");
    return { id: category.key, label: plainStepLabel(category.label), state: category.state === "replayed" ? "completed" : timelineState(category.state),
      ...(first === undefined ? {} : { stepId: first.id, time: first.time }),
      ...(stageSystem === undefined ? {} : { system: stageSystem }),
      ...(category.durationSec === undefined ? {} : { durationLabel: formatDuration(category.durationSec) }),
      substeps: category.members.map(member => {
        if (member.nodeId === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
        return { id: member.nodeId, label: plainStepLabel(member.label),
        state: member.state === "replayed" ? "completed" : timelineState(member.state),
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

function groupProjectedSteps(
  steps: LogStep[],
  order: ReadonlyMap<string, number>,
  node: ReadonlyMap<string, string | undefined>,
  groupable: ReadonlySet<string>,
  categoryOf: ReturnType<typeof validateRunLogSnapshot>["categoryOf"],
) {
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
  return { grouped, named };
}

/** The run-level card is stamped at the last recorded row, not at its stage's heading. */
function lastRecordedTime(steps: readonly LogStep[]): string | undefined {
  const last = steps.at(-1), entry = last?.entries.at(-1);
  return entry !== undefined && "time" in entry && typeof entry.time === "string" ? entry.time : last?.time;
}

export function gateOpen(detail: RunDetailWire): boolean {
  return detail.gate.state === "open" && detail.gate.nodeId !== undefined && detail.captures !== undefined && detail.captures.state !== "error";
}
