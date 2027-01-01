import type { IdentityGateDetailWire, LogRowWire, NativeRunEventWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import { runTimelineOwnerResolver } from "../../rules/runs/run-timeline-owner.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { logRowsOf, type NotePage } from "../surfaces/run-detail/logs-model.js";
import { workbookReferenceTimelineEvent, type WorkbookReferenceChoice } from "../surfaces/run-detail/logs/workbook-write-model.js";

export class RunLogIdentityError extends Error {
  readonly code = "LOGS_IDENTITY_REFUSED";
}

export interface RunLogSnapshot {
  readonly detail: RunDetailWire;
  readonly logs: NotePage;
  readonly sections: readonly RunDetailSectionResponse[];
  readonly unavailableEvidence: readonly string[];
}

export type RunLogSection<Kind extends RunDetailSectionResponse["section"]> = Extract<RunDetailSectionResponse, { section: Kind }>;
export type TimelineEvent = RunDetailWire["timeline"]["events"][number];
export type TimelineCategory = NonNullable<RunDetailWire["timeline"]["steps"]>[number];
export type CategoryOf = (nodeId: string | undefined) => TimelineCategory | undefined;

export function requireNative(value: NativeRunEventWire | undefined): NativeRunEventWire {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

export function requireOrder(value: number | undefined): number {
  if (value === undefined) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISSING");
  return value;
}

export function matchesOpenGateEvent(detail: RunDetailWire, event: TimelineEvent): boolean {
  const { gate, header } = detail;
  if (gate.state !== "open" || gate.nodeId === undefined || event.state !== "blocked" || event.at !== gate.openedAt) return false;
  const native = requireNative(event.native);
  return native.nodeId === gate.nodeId && native.attempt === header.attempt;
}

export function gateTimelineOwner(detail: RunDetailWire, gate: IdentityGateDetailWire): TimelineEvent | undefined {
  return gate.order === undefined ? undefined : detail.timeline.events.find(event => event.native?.order === gate.order);
}

interface IdentityCheck {
  readonly detail: RunDetailWire;
  readonly eventIds: Set<string>;
  readonly orders: Set<number>;
  readonly categoryOf: CategoryOf;
}

function nativeOf(detail: RunDetailWire, value: NativeRunEventWire | undefined): NativeRunEventWire {
  if (value === undefined || value.runId !== detail.runId || value.traceId !== detail.header.traceId
    || value.attempt > detail.header.attempt) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISMATCH");
  return value;
}

function claimIdentity(check: Pick<IdentityCheck, "eventIds" | "orders">, identity: NativeRunEventWire, code: string): void {
  if (check.eventIds.has(identity.eventId) || check.orders.has(identity.order)) throw new RunLogIdentityError(code);
  check.eventIds.add(identity.eventId);
  check.orders.add(identity.order);
}

function missingCategory({ detail, categoryOf }: IdentityCheck, nodeId: string | undefined): boolean {
  return detail.header.workflowUnavailable !== true && nodeId !== undefined && categoryOf(nodeId) === undefined;
}

function checkLogRow(detail: RunDetailWire, row: LogRowWire, identity: NativeRunEventWire): void {
  if (row.kind !== "note") {
    if (row.attempt !== identity.attempt || row.traceId !== identity.traceId
      || row.spanPath !== identity.spanPath || row.producer.nodeId !== identity.nodeId) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
    return;
  }
  if (row.note.runId !== detail.runId || row.note.native === undefined
    || canonicalJsonStringify(row.note.native) !== canonicalJsonStringify(identity)) throw new RunLogIdentityError("RUN_LOG_NOTE_IDENTITY_MISMATCH");
}

function checkLogRows(detail: RunDetailWire, rows: readonly LogRowWire[]): Pick<IdentityCheck, "eventIds" | "orders"> {
  const claimed = { eventIds: new Set<string>(), orders: new Set<number>() };
  for (const row of rows) {
    const identity = nativeOf(detail, row.native);
    if (identity.spanPath === undefined) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_MISMATCH");
    claimIdentity(claimed, identity, "RUN_LOG_NATIVE_IDENTITY_DUPLICATE");
    checkLogRow(detail, row, identity);
  }
  if (new Set(rows.map(row => row.logId)).size !== rows.length) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_DUPLICATE");
  return claimed;
}

function checkCategory(category: TimelineCategory, categoryOf: CategoryOf): void {
  for (const member of category.members) {
    if (member.nodeId === undefined || member.categoryKey !== category.key
      || [member.nodeId, ...member.additionalNodeIds ?? []].some(nodeId => categoryOf(nodeId) !== category)) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
  }
}

function checkCategories(categories: readonly TimelineCategory[]): CategoryOf {
  const resolveOwner = runTimelineOwnerResolver(categories);
  const categoryOf: CategoryOf = nodeId => {
    const owner = resolveOwner(nodeId);
    return owner.kind === "owned" ? owner.step : undefined;
  };
  const keys = new Set<string>();
  for (const category of categories) {
    if (category.key === undefined || keys.has(category.key)) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISMATCH");
    keys.add(category.key);
    checkCategory(category, categoryOf);
  }
  return categoryOf;
}

function checkTimelineEvent(check: IdentityCheck, event: TimelineEvent): void {
  const { detail, categoryOf } = check;
  const identity = nativeOf(detail, event.native);
  if (identity.nodeId === undefined || event.categoryKey !== categoryOf(identity.nodeId)?.key
    || event.categoryKey === undefined && detail.header.workflowUnavailable !== true) throw new RunLogIdentityError("RUN_LOG_TIMELINE_IDENTITY_MISMATCH");
  claimIdentity(check, identity, "RUN_LOG_TIMELINE_IDENTITY_MISMATCH");
}

function checkAvailableReference(detail: RunDetailWire, choice: WorkbookReferenceChoice, owner: TimelineEvent | undefined): void {
  const { resolution } = choice;
  if (resolution.state !== "available") return;
  const { gate, header, rowRevision } = detail;
  const gateId = resolution.target.gateId.valueOf();
  const current = choice.native.attempt === header.attempt && resolution.target.expectedVersion.valueOf() === rowRevision.valueOf();
  const waiting = gate.state === "open" && gate.nodeId?.valueOf() === gateId && owner?.state === "blocked" && owner.at === gate.openedAt;
  if (owner?.native?.nodeId?.valueOf() !== gateId || !current || !waiting) throw new RunLogIdentityError("RUN_GATE_IDENTITY_MISMATCH");
}

function checkWorkbookWrites(check: IdentityCheck, { payload }: RunLogSection<"workbook-writes">): void {
  const { detail } = check;
  for (const operation of payload.operations) claimIdentity(check, nativeOf(detail, operation.native), "RUN_LOG_DECISION_IDENTITY_DUPLICATE");
  if (payload.runId !== detail.runId) throw new RunLogIdentityError("RUN_WORKBOOK_IDENTITY_MISMATCH");
  for (const choice of payload.referenceChoices ?? []) {
    const identity = nativeOf(detail, choice.native);
    const owner = workbookReferenceTimelineEvent(choice, detail);
    if (identity.spanPath !== detail.header.traceId || missingCategory(check, identity.nodeId)) throw new RunLogIdentityError("RUN_LOG_REFERENCE_IDENTITY_MISMATCH");
    if (owner === undefined) claimIdentity(check, identity, "RUN_LOG_DECISION_IDENTITY_DUPLICATE");
    checkAvailableReference(detail, choice, owner);
  }
}

function checkIdentityGate({ detail, orders }: IdentityCheck, gate: IdentityGateDetailWire): void {
  const owner = gateTimelineOwner(detail, gate);
  if (gate.runId !== detail.runId || owner !== undefined && (!matchesOpenGateEvent(detail, owner) || gate.parkedAt !== owner.at)) {
    throw new RunLogIdentityError("RUN_LOG_GATE_IDENTITY_MISMATCH");
  }
  if (owner !== undefined) return;
  const order = requireOrder(gate.order);
  if (orders.has(order)) throw new RunLogIdentityError("RUN_LOG_DECISION_IDENTITY_DUPLICATE");
  orders.add(order);
}

function claimDecision(check: IdentityCheck, native: NativeRunEventWire | undefined): NativeRunEventWire {
  const identity = nativeOf(check.detail, native);
  claimIdentity(check, identity, "RUN_LOG_DECISION_IDENTITY_DUPLICATE");
  if (missingCategory(check, identity.nodeId)) throw new RunLogIdentityError("RUN_LOG_NODE_CATEGORY_MISSING");
  return identity;
}

function checkSection(check: IdentityCheck, section: RunDetailSectionResponse): void {
  if (section.section === "workbook-writes") checkWorkbookWrites(check, section);
  else if (section.section === "identity-gate" && section.payload.state === "available") checkIdentityGate(check, section.payload.value);
  else if (section.section === "parked-write") {
    const write = section.payload, identity = claimDecision(check, write.native);
    if (write.runId !== identity.runId || write.runAttempt !== identity.attempt || identity.nodeId === undefined) throw new RunLogIdentityError("RUN_LOG_WRITE_IDENTITY_MISMATCH");
  } else if (section.section === "failure" && section.payload.state === "available") {
    const failure = section.payload.value, identity = claimDecision(check, failure.native);
    if (failure.runId !== identity.runId || failure.attempt !== identity.attempt || failure.nodeId !== identity.nodeId) throw new RunLogIdentityError("RUN_LOG_FAILURE_IDENTITY_MISMATCH");
  }
}

export function validateRunLogSnapshot(snapshot: RunLogSnapshot) {
  const { detail, logs } = snapshot;
  if (logs.runId !== detail.runId) throw new RunLogIdentityError("RUN_LOG_NATIVE_IDENTITY_MISMATCH");
  const rows = logRowsOf(logs, "native-identity");
  const claimed = checkLogRows(detail, rows);
  if (detail.timeline.steps === undefined && detail.header.workflowUnavailable !== true) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISSING");
  const categories = detail.timeline.steps ?? [];
  const categoryOf = checkCategories(categories);
  const check: IdentityCheck = { ...claimed, detail, categoryOf };
  for (const event of detail.timeline.events) checkTimelineEvent(check, event);
  for (const row of rows) if (missingCategory(check, row.native?.nodeId)) throw new RunLogIdentityError("RUN_LOG_NODE_CATEGORY_MISSING");
  for (const section of snapshot.sections) checkSection(check, section);
  return { categories, categoryOf, rows };
}
