import type { RunPanel } from "../../models/dashboard/subscription.js";
import type { NativeRunEventWire, IdentityGateDetailWire, ParkedWriteDetailWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { runTimelineOwnerResolver } from "../../rules/runs/run-timeline-owner.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../client/index.js";
import { appendLogPage, logRowsOf, type NotePage } from "../surfaces/run-detail/logs-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { workbookReferenceTimelineEvent } from "../surfaces/run-detail/logs/workbook-write-model.js";
import { createKeptResults } from "./async-resource.js";
import type { RunWiringState } from "./run-wiring-adapter.js";

export class RunLogIdentityError extends Error {
  readonly code = "LOGS_IDENTITY_REFUSED";
}

/** The run moved past the selected row while it was read; its logs are still the selected run's to show. */
class RunLogSelectionBehindError extends RunLogIdentityError {
  override name = "RunLogSelectionBehindError";
  constructor(readonly snapshot: RunLogSnapshot) { super("RUN_DETAIL_REVISION_AHEAD"); }
}

export function requireNative(value: NativeRunEventWire | undefined): NativeRunEventWire {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

export function requireOrder(value: number | undefined): number {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

/** The timeline event the identity review takes the place of: the gate opening at the review's log position. */
export function gateTimelineOwner(detail: RunDetailWire, gate: IdentityGateDetailWire): RunDetailWire["timeline"]["events"][number] | undefined {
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

export function validateRunLogSnapshot(snapshot: RunLogSnapshot) {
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
