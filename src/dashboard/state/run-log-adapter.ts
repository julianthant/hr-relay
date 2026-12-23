import type { ParkedWriteDetailWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { RunPanel } from "../../models/dashboard/subscription.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import type { DashboardClient } from "../client/index.js";
import { appendLogPage, logRowsOf, type NotePage } from "../surfaces/run-detail/logs-model.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { createKeptResults } from "./async-resource.js";
import { RunLogIdentityError, validateRunLogSnapshot, type RunLogSection, type RunLogSnapshot } from "./run-log-identity.js";
import type { RunWiringState } from "./run-wiring-adapter.js";

export { projectRunLogs } from "./run-log-projection.js";
export type { RunLogSnapshot } from "./run-log-identity.js";

class RunLogSelectionBehindError extends RunLogIdentityError {
  override name = "RunLogSelectionBehindError";
  constructor(readonly snapshot: RunLogSnapshot) { super("RUN_DETAIL_REVISION_AHEAD"); }
}

type CheckParkedWrite = Extract<DashboardCommandRequest, { family: "worker-browser"; type: "check-parked-write" }>;

function sameHeldAttempt(target: CheckParkedWrite["target"], write: ParkedWriteDetailWire): boolean {
  return target.runId === write.runId && target.runAttempt === write.runAttempt
    && target.traceId === write.native?.traceId && target.nodeId === write.native.nodeId
    && target.writeIntentId === write.writeIntentId && target.intentGeneration === write.generation;
}

export function sameHeldOccurrence(envelope: DashboardCommandRequest, write: ParkedWriteDetailWire | undefined): boolean {
  if (envelope.family !== "worker-browser" || envelope.type !== "check-parked-write" || write === undefined) return false;
  const target = envelope.target;
  const action = write.actions.find(action => action.kind === "command" && action.command === "recheck-write");
  return action?.kind === "command" && action.writeTarget !== undefined && sameHeldAttempt(target, write)
    && target.runVersion === action.expectedVersion
    && target.writeAttemptId === action.writeTarget.writeAttemptId && target.bindingProofDigest === action.writeTarget.bindingProofDigest
    && target.occurrenceKeyDigest === action.writeTarget.occurrenceKeyDigest;
}

type RunReads = Pick<DashboardClient, "runDetail" | "runSection">;
export type RowIdentity = Pick<LogSelection["row"], "runId" | "attempt" | "traceId" | "workflowId" | "rowRevision">;

const PANEL_SECTIONS: readonly string[] = ["captures", "identity-gate", "parked-write", "failure", "workbook-writes"];

function panelSections(detail: RunDetailWire) {
  return detail.availableSections.filter(name => PANEL_SECTIONS.includes(name) && (name !== "captures" || detail.captures?.state === "available"));
}

function sameRun(row: RowIdentity, detail: RunDetailWire): boolean {
  return detail.header.traceId === row.traceId && detail.header.attempt === row.attempt && detail.header.workflowId === row.workflowId;
}

async function readRemainingLogs(client: RunReads, runId: RowIdentity["runId"], first: NotePage, signal: AbortSignal): Promise<NotePage> {
  let logs = first;
  const cursors = new Set<string>();
  while (logs.nextCursor.state === "present") {
    signal.throwIfAborted();
    const cursor = logs.nextCursor.value;
    if (cursors.has(cursor)) throw new RunLogIdentityError("RUN_LOG_CURSOR_REPEATED");
    cursors.add(cursor);
    const next = await client.runSection(runId, "logs", { cursor, signal });
    if (next.section !== "logs") throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
    logs = appendLogPage(logs, cursor, next.payload);
  }
  return logs;
}

export async function readRunLogs(client: RunReads, selection: LogSelection, signal: AbortSignal): Promise<RunLogSnapshot> {
  const { row } = selection;
  const firstPage = client.runSection(row.runId, "logs", { signal }).catch((error: unknown) => ({ error }));
  const detail = await client.runDetail(row.runId, signal);
  if (detail.runId !== row.runId || detail.rowRevision < row.rowRevision || !sameRun(row, detail)) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
  signal.throwIfAborted();
  if (!detail.availableSections.includes("logs")) throw new RunLogIdentityError("RUN_LOGS_UNAVAILABLE");
  const section = await firstPage;
  if ("error" in section) throw section.error;
  if (section.section !== "logs" || section.payload.runId !== row.runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  logRowsOf(section.payload, "initial");
  const logs = await readRemainingLogs(client, row.runId, section.payload, signal);
  const unavailableEvidence = checkRunPanelLogs(row, detail, logs);
  signal.throwIfAborted();
  const sections = await Promise.all(panelSections(detail).map(name => client.runSection(row.runId, name, { signal })));
  const snapshot = checkRunPanelSections(row, { detail, logs, sections, unavailableEvidence });
  if (detail.rowRevision > row.rowRevision) throw new RunLogSelectionBehindError(snapshot);
  return snapshot;
}

function checkRunPanelLogs(row: RowIdentity, detail: RunDetailWire, logs: NotePage): readonly string[] {
  if (detail.captures !== undefined && detail.captures.state !== "error" && ((detail.captures.state === "available") !== detail.availableSections.includes("captures"))) throw new RunLogIdentityError("RUN_CAPTURE_CAPABILITY_MISMATCH");
  if (logRowsOf(logs, "identity").some(log => log.kind !== "note" && (log.attempt > row.attempt || log.traceId !== row.traceId))) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
  return detail.captures?.state === "error" ? ["Captures unavailable"] : [];
}

function checkWorkbookSection(row: RowIdentity, { rowRevision, gate }: RunDetailWire, { payload }: RunLogSection<"workbook-writes">): void {
  if (payload.runId !== row.runId) throw new RunLogIdentityError("RUN_WORKBOOK_IDENTITY_MISMATCH");
  if (payload.referenceChoices?.some(({ resolution }) => resolution.state === "available"
    && (resolution.target.expectedVersion.valueOf() !== rowRevision.valueOf() || gate.state !== "open"
      || gate.nodeId?.valueOf() !== resolution.target.gateId.valueOf()))) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
}

function checkFailureSection(row: RowIdentity, detail: RunDetailWire, { payload }: RunLogSection<"failure">): void {
  if (payload.state !== "available") return;
  const { attempt, traceId, workflowId, recovery } = payload.value;
  if (attempt !== row.attempt || traceId !== row.traceId || workflowId !== row.workflowId
    || recovery !== undefined && recovery.expectedVersion !== detail.rowRevision) throw new RunLogIdentityError("RUN_FAILURE_IDENTITY_MISMATCH");
}

function checkGateSection(detail: RunDetailWire, { payload }: RunLogSection<"identity-gate">): void {
  if (payload.state === "available" && (payload.value.expectedVersion !== detail.rowRevision || detail.gate.state !== "open")) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
}

function checkPanelSection(row: RowIdentity, detail: RunDetailWire, section: RunDetailSectionResponse): void {
  switch (section.section) {
    case "workbook-writes":
      checkWorkbookSection(row, detail, section);
      break;
    case "captures":
      if (detail.captures?.state !== "available" || detail.captures.artifactCount !== section.payload.artifacts.length) throw new RunLogIdentityError("RUN_CAPTURE_CAPABILITY_MISMATCH");
      break;
    case "identity-gate":
      checkGateSection(detail, section);
      break;
    case "failure":
      checkFailureSection(row, detail, section);
      break;

    case "parked-write":
      if (section.payload.runAttempt !== row.attempt) throw new RunLogIdentityError("RUN_WRITE_IDENTITY_MISMATCH");
      break;
    default: break;
  }
}

function checkRunPanelSections(row: RowIdentity, panel: RunLogSnapshot): RunLogSnapshot {
  const { detail, sections } = panel;
  for (const section of sections) checkPanelSection(row, detail, section);
  const unjoined = sections.some(section => section.section === "identity-gate" && section.payload.state === "available")
    && detail.gate.state === "open" && detail.gate.nodeId === undefined;
  const snapshot = unjoined ? { ...panel, unavailableEvidence: [...panel.unavailableEvidence, "Identity decision join not supplied"] } : panel;
  validateRunLogSnapshot(snapshot);
  return snapshot;
}

export const KEPT_RUN_LOGS_LIMIT = 20;

export interface RunLogAuthority { readonly epoch: object | undefined; readonly actorId: string | undefined }
const keptRunLogs = createKeptResults<RunLogSnapshot | undefined>(KEPT_RUN_LOGS_LIMIT);

export function keepRunLogs(client: object, authority: RunLogAuthority, snapshot: RunLogSnapshot): void {
  keptRunLogs.keep(client, [authority.epoch, authority.actorId], snapshot.detail.runId, { value: snapshot, at: snapshot.detail.rowRevision });
}

export function forgetRunLogs(client: object, authority: RunLogAuthority, runId: RowIdentity["runId"]): void {
  keptRunLogs.keep(client, [authority.epoch, authority.actorId], runId, { value: undefined, at: 0 });
}

export function keptRunLogsState(client: object, authority: RunLogAuthority, row: RowIdentity): RunWiringState | undefined {
  const snapshot = keptRunLogs.get(client, [authority.epoch, authority.actorId], row.runId)?.value;
  return snapshot !== undefined && sameRun(row, snapshot.detail) ? { state: "loading", snapshot } : undefined;
}

function sectionRunId({ payload }: RunDetailSectionResponse): string | undefined {
  if ("runId" in payload) return payload.runId;
  return "state" in payload && payload.state === "available" && "runId" in payload.value ? payload.value.runId : undefined;
}

function checkCarriedSections(detail: RunDetailWire, sections: readonly RunDetailSectionResponse[], runId: string): void {
  const declared = panelSections(detail);
  const carried = new Set<string>(sections.map(section => section.section));
  if (carried.size !== sections.length || carried.size !== declared.length || declared.some(name => !carried.has(name))) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  for (const section of sections) {
    const owner = sectionRunId(section);
    if (owner !== undefined && owner !== runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  }
}

export function runPanelSnapshot(row: RowIdentity, panel: Extract<RunPanel, { state: "available" }>): RunLogSnapshot {
  const { detail, logs, sections } = panel;
  if (detail.runId !== row.runId || !sameRun(row, detail)) throw new RunLogIdentityError("RUN_DETAIL_IDENTITY_MISMATCH");
  if (!detail.availableSections.includes("logs")) throw new RunLogIdentityError("RUN_LOGS_UNAVAILABLE");
  if (logs.runId !== row.runId) throw new RunLogIdentityError("RUN_SECTION_IDENTITY_MISMATCH");
  logRowsOf(logs, "initial");
  checkCarriedSections(detail, sections, row.runId);
  return checkRunPanelSections(row, { detail, logs, sections, unavailableEvidence: checkRunPanelLogs(row, detail, logs) });
}
