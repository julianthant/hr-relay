import { containsDryRunSample } from "../../../models/workflow/dry-run.js";
import { buildUiTaskLinks } from "../../systems/ui-task-links.js";
import { LogDisplayRefusedError, LogIdentityRefusedError } from "../commands/refusals.js";
import { z } from "zod";
import type { ObservedLogRowWireSchema } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { ObservedDataPointWire, SpanEventWire } from "../../../models/events/span-wire.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import { classifyEvidenceLeaf } from "../../../models/trust/evidence-classification.js";
import { TaskIdSchema, type TaskId } from "../../../rules/identity/ids.js";
import { RedactedFieldSchema, redactValue } from "../../../rules/redaction/redaction.js";
import type { RunDetailQueryDeps, RunDetailDataOriginView } from "./run-detail-types.js";

import type { RunLogScanEntry } from "./run-logs.js";
import { logIdOf } from "./run-log-snapshots.js";

type RunAtRestNote = Extract<RunLogScanEntry, { kind: "note" }>["note"];
const UI_LABELS = new Map(buildUiTaskLinks().map(entry => [entry.id, entry]));

const LEVEL_MAP = { error: "error", warn: "warning", waiting: "warning", step: "info", success: "info", debug: "info" } as const;

type ObservedOperatorField = Extract<NonNullable<z.infer<typeof ObservedLogRowWireSchema>["displayFields"]>[number],
  { value: string }> & { point: ObservedDataPointWire };

function historicalDisplayField(direction: "read" | "write", label: string, field: string): ObservedOperatorField {
  const value = "Unavailable for this historical run";
  return { direction, label, value, point: { direction, field, values: [{ key: field, value,
    state: "allowed", classification: "safe-diagnostic", transform: "allow" }] } };
}

export function observedFieldsForLogs(entry: Extract<RunLogScanEntry, { kind: "observed" }>) {
  if (entry.producer.presentationUnavailable) {
    return entry.event.points.slice(0, 1).map(point => historicalDisplayField(point.direction, "Historical observation", point.field));
  }
  return projectObservedOperatorFields(entry.event, entry.producer.operatorFields, entry.historical);
}

const atPath = (value: unknown, path: readonly string[], order: readonly number[] = [],
  address: readonly (string | number)[] = []): readonly Readonly<{ observed: unknown; order: readonly number[]; address: readonly (string | number)[] }>[] => {
  if (Array.isArray(value)) return value.flatMap((member, index) => atPath(member, path, [...order, index], [...address, index]));
  if (path.length === 0) return [{ observed: value, order, address }];
  const [head, ...tail] = path;
  return head !== undefined && value !== null && typeof value === "object" && Object.hasOwn(value, head)
    ? atPath(Reflect.get(value, head), tail, order, [...address, head]) : [];
};

type Observation = Extract<SpanEventWire, { t: "data.observed" }>;
type DisplayValue = ObservedDataPointWire["values"][number];
type OperatorField = NonNullable<RunDetailDataOriginView["operatorFields"]>[number];

function isSalaryCostTransferObservation(event: Observation): boolean {
  return event.workflow === "salary-cost-transfer" || event.workflow === "salary-cost-transfer-transfer";
}

function projectTransferValue(taskId: TaskId, retained: DisplayValue): DisplayValue {
  const { rawValue: _rawValue, ...value } = RedactedFieldSchema.parse(retained);
  if (value.state === "redacted") return value;
  const { classification, transform } = classifyEvidenceLeaf({ kind: "task-output", taskId }, value.key);
  if (value.classification !== classification || (value.state === "transformed" && value.transform !== transform)
    || (transform === "allow" && value.value !== null && typeof value.value === "object")) {
    throw new Error(`Invalid Salary Cost Transfer observation field: ${value.key}`);
  }
  return value.state === "transformed" ? value : { key: value.key, ...redactValue(classification, transform, value.value) };
}

function operatorObservationPoints(event: Observation): Observation["points"] {
  if (!isSalaryCostTransferObservation(event)) return event.points;
  const taskId = TaskIdSchema.parse(event.taskId);
  return event.points.map(point => ({ ...point, values: point.values.map(value => projectTransferValue(taskId, value)) }));
}

function fieldsAtPath(event: Observation, point: ObservedDataPointWire, value: DisplayValue,
  { field, historical }: { field: OperatorField; historical: boolean }) {
  const exact = field.fieldPath === value.key;
  const values = value.state === "allowed" ? atPath(value.value, exact ? [] : field.fieldPath.slice(value.key.length + 1).split("."))
    : exact && (value.state === "redacted" || isSalaryCostTransferObservation(event))
      ? [{ observed: value.state === "redacted" ? "Redacted" : value.value, order: [], address: [] }] : [];
  return values.flatMap<{ order: readonly number[]; field: ObservedOperatorField }>(({ observed, order, address }) => {
    if (typeof observed !== "string" && typeof observed !== "number" && typeof observed !== "boolean") return [];
    if (value.state === "allowed" && field.display !== undefined && historical) {
      return [{ order, field: historicalDisplayField(point.direction, field.label, field.fieldPath) }];
    }
    const text = displayValue(value, field, observed);
    const pointAddress = [...(value.key === point.field ? [] : value.key.slice(point.field.length + 1).split(".")), ...address];
    const origin = resolveObservationOrigin(event, point, pointAddress);
    return text.trim().length === 0 ? [] : [{ order, field: { direction: point.direction, label: field.label, value: text,
      ...(field.declaration === undefined ? {} : { causal: { declaration: field.declaration, origin } }),
      point: { direction: point.direction, field: field.fieldPath, values: [value.state === "allowed"
        ? { ...value, key: field.fieldPath, value: observed, rawValue: undefined }
        : { ...value, key: field.fieldPath, rawValue: undefined }] } } }];
  });
}

function displayValue(value: DisplayValue, field: OperatorField, observed: string | number | boolean) {
  const mapped = value.state === "allowed" && field.display !== undefined ? field.display.cases.find(entry => entry.value === observed) : undefined;
  if (value.state === "allowed" && field.display !== undefined && mapped === undefined) throw new LogDisplayRefusedError();
  return mapped?.text ?? String(observed);
}

export function projectObservedOperatorFields(event: Extract<SpanEventWire, { t: "data.observed" }>,
  operatorFields: RunDetailDataOriginView["operatorFields"], historical = false): ObservedOperatorField[] {
  const project = (point: ObservedDataPointWire, value: DisplayValue) =>
    (operatorFields ?? []).filter(field => field.kind === "output" &&
      (field.fieldPath === value.key || field.fieldPath.startsWith(`${value.key}.`))).flatMap(field => fieldsAtPath(event, point, value, { field, historical }))
    .sort((left, right) => {
      for (let index = 0; index < Math.max(left.order.length, right.order.length); index++) {
        const difference = (left.order[index] ?? -1) - (right.order[index] ?? -1);
        if (difference !== 0) return difference;
      }
      return 0;
    }).map(({ field }) => field);
  return operatorObservationPoints(event).flatMap(point => point.values.flatMap(value => project(point, value)));
}

function actionKind(action: NonNullable<RunAtRestNote["action"]>) {
  return action.kind === "screenshot" ? "screenshot" as const
    : ["typed", "selected", "set", "cleared"].includes(action.kind) ? "fill" as const
      : ["read", "checked", "verified"].includes(action.kind) ? "read" as const
        : ["clicked", "pressed", "opened"].includes(action.kind) ? "click" as const : "action" as const;
}

function operatorActionOf(note: RunAtRestNote) {
  const action = note.action;
  if (action === undefined) return undefined;
  const registered = UI_LABELS.get(action.targetId);
  const occurrence = action.operation;
  const kind = actionKind(action);
  return { kind, label: kind === "screenshot" ? "Screenshot" : registered?.label ?? "Action label unavailable",
    ...(kind === "screenshot" ? {} : { registryLabel: true as const }),
    ...(action.physicalSessionId === undefined ? {} : { sessionId: action.physicalSessionId }),
    ...(registered === undefined ? {} : { system: registered.system }),
    ...(occurrence?.state === undefined ? {} : { state: occurrence.state }),
    ...(occurrence?.reason === undefined ? {} : { reason: occurrence.reason }),
  };
}

function nativeIdentity(entry: RunLogScanEntry) {
  const identity = entry.kind === "note" ? entry.note : entry.event;
  const nodeId = entry.kind !== "note" ? entry.producer.nodeId
    : entry.note.action?.operation?.nodeId ?? entry.note.confirmedAction?.action.nodeId
      ?? (entry.note.action === undefined ? undefined : nodeIdOfTaskSpanPath(entry.note.spanPath));
  return { eventId: entry.line.file.path.replace(/^timeline:/u, ""), order: entry.line.lineNumber,
    runId: identity.runId, attempt: identity.attempt, traceId: identity.traceId, spanPath: identity.spanPath,
    ...(nodeId === undefined ? {} : { nodeId }) };
}

function noteRow(entry: Extract<RunLogScanEntry, { kind: "note" }>, sequence: number, native: ReturnType<typeof nativeIdentity>, logId: string) {
  const operatorAction = operatorActionOf(entry.note);
  let screenshot;
  if (entry.note.action?.kind === "screenshot" && entry.note.action.targetId.endsWith(".task-capture")) {
    const association = z.templateLiteral([z.uuid(), ":", z.uuid()]).safeParse(entry.note.action.value);
    if (!association.success || entry.note.action.physicalSessionId === undefined || native.nodeId === undefined) {
      throw new LogIdentityRefusedError("RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH");
    }
    const [bundleId, artifactId] = association.data.split(":");
    screenshot = { bundleId, artifactId, sessionId: entry.note.action.physicalSessionId };
  }
  return {
    kind: "note",
    native,
    logId,
    sequence,
    note: {
      native,
      noteId: logId,
      runId: entry.note.runId,
      sequence,
      at: entry.note.ts,
      level: LEVEL_MAP[entry.note.level],
      message: operatorAction === undefined ? entry.note.message : operatorAction.kind === "screenshot"
        ? "Screenshot" : `${{ fill: "Fill", click: "Click", read: "Read", action: "Action" }[operatorAction.kind]}: ${operatorAction.label}`,
      ...(operatorAction === undefined ? {} : { operatorAction }),
      ...(screenshot === undefined ? {} : { screenshot }),
      ...(entry.note.fields === undefined ? {} : { fields: entry.note.fields }),
    },
  };
}

export function logRowOf(entry: RunLogScanEntry, sequence: number,
  { authority, operatorOnly = false, unreadLabels = [] }: { authority?: RunRecord; operatorOnly?: boolean; unreadLabels?: readonly string[] } = {}): unknown {
  const logId = logIdOf(entry);
  const native = nativeIdentity(entry);
  if (entry.kind === "note") return noteRow(entry, sequence, native, logId);
  const { operatorFields: _operatorFields, presentationUnavailable: _presentationUnavailable, ...producer } = entry.producer;
  if (entry.kind === "observed") {
    const fields = operatorOnly ? observedFieldsForLogs(entry).map(field => authority?.envelope.dryRun && containsDryRunSample(field.value)
      ? { ...field, label: `dry-run sample: ${field.label}` } : field) : undefined;
    return {
      kind: "observed",
      native,
      logId,
      sequence,
      at: entry.event.observedAt,
      attempt: entry.event.attempt,
      traceId: entry.event.traceId,
      spanPath: entry.event.spanPath,
      producer,
      points: fields?.map(field => field.point) ?? operatorObservationPoints(entry.event),
      ...(fields === undefined ? {} : { displayFields: [...fields.map(({ point: _point, ...field }) => field),
        ...unreadLabels.map(label => ({ direction: "read" as const, label, unread: true as const }))] }),
    };
  }
  return {
    kind: "transaction-fenced",
    native,
    logId,
    sequence,
    at: entry.event.ts,
    attempt: entry.event.attempt,
    traceId: entry.event.traceId,
    spanPath: entry.event.spanPath,
    producer,
  };
}

export function unreadReadFields(deps: RunDetailQueryDeps, authority: RunRecord, entries: readonly RunLogScanEntry[]) {
  const { lifecycle } = authority;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed" || lifecycle.failureId === undefined) return undefined;
  const failure = deps.trust?.getFailure(lifecycle.failureId);
  if (failure?.nodeId === undefined || failure.taskId === undefined) return undefined;
  const origin = deps.descriptors.resolve(authority.envelope.workflow)?.dataOrigins
    ?.find(entry => entry.nodeId === failure.nodeId && entry.taskId === failure.taskId);
  if (origin?.dir !== "read") return undefined;
  const observed = entries.filter((entry): entry is Extract<RunLogScanEntry, { kind: "observed" }> => entry.kind === "observed"
    && entry.producer.nodeId === failure.nodeId && entry.producer.taskId === failure.taskId && entry.event.attempt === failure.attempt);
  return missingLabels(observed);
}

function missingLabels(observed: Extract<RunLogScanEntry, { kind: "observed" }>[]) {
  const last = observed.at(-1);
  if (last === undefined) return undefined;
  const keys = observed.flatMap(entry => entry.event.points.flatMap(point => point.values.map(({ key }) => key)));
  const outputs = (last.producer.operatorFields ?? []).filter(field => field.kind === "output");
  const seen = new Set(outputs.filter(field => keys.some(key => field.fieldPath === key || field.fieldPath.startsWith(`${key}.`)))
    .map(({ label }) => label));
  const labels = [...new Set(outputs.map(({ label }) => label))].filter(label => !seen.has(label));
  return labels.length === 0 ? undefined : { logId: logIdOf(last), labels };
}
