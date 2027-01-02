import { CollectionArtifactOutputSchema, type ArtifactRef, type CollectionArtifactOutput } from "../../../models/artifacts/artifacts.js";
import { ReadCrmWorksheetArchives } from "../../../models/workflows/crm-doc-download/read-worksheet-archives.js";
import type { GeneratedArtifact } from "../../../models/artifacts/generated-artifact.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { crmArchiveManifest, isCrmArchive } from "../../storage/artifacts/artifact-sink.js";
import { I9_ID_MISMATCH } from "../../../rules/i9-check/retention.js";
import { containsDryRunSample } from "../../../models/workflow/dry-run.js";
import { buildUiTaskLinks } from "../../systems/ui-task-links.js";
import { LogDisplayRefusedError, LogIdentityRefusedError } from "../commands/refusals.js";
import { z } from "zod";
import type { ObservedLogRowWireSchema } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { ObservedDataPointWire, SpanEventWire } from "../../../models/events/span-wire.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { RunDetailQueryDeps, RunDetailDataOriginView } from "./run-detail-types.js";

import type { ObservationScan, RunLogScanEntry } from "./run-logs.js";
import { logIdOf } from "./run-log-snapshots.js";

type RunAtRestNote = Extract<RunLogScanEntry, { kind: "note" }>["note"];
const UI_LABELS = new Map(buildUiTaskLinks().map(entry => [entry.id, entry]));

const LEVEL_MAP = { error: "error", warn: "warning", waiting: "warning", step: "info", success: "info", debug: "info" } as const;

export type ObservedOperatorField = Extract<NonNullable<z.infer<typeof ObservedLogRowWireSchema>["displayFields"]>[number],
  { value: string }> & { point: ObservedDataPointWire };

function unavailableDisplayField(direction: "read" | "write", label: string, field: string, value = "Unavailable for this historical run"): ObservedOperatorField {
  return { direction, label, value, point: { direction, field, values: [{ key: field, value,
    state: "allowed", classification: "safe-diagnostic", transform: "allow" }] } };
}

export function observedFieldsForLogs({ event, producer }: ObservationScan, historical: boolean): readonly ObservedOperatorField[] {
  if (producer.presentationUnavailable) {
    return event.points.slice(0, 1).map(point => unavailableDisplayField(point.direction, "Historical observation", point.field));
  }
  const fields = projectObservedOperatorFields(event, producer.operatorFields, historical);
  if (historical || producer.taskId !== "workflow:i9-check/read-retention-row") return fields;
  const values = event.points.flatMap(point => point.values);
  const has = (key: string, text: string) => values.some(value => value.key === key && value.state === "allowed" && value.value === text);
  const { foundInUcpath, notes, label } = I9_ID_MISMATCH;
  if (!has("row.foundInUcpath", foundInUcpath) || !has("row.notes", notes)) return fields;
  return projectObservedOperatorFields(event, [
    { kind: "output", fieldPath: "row.foundInUcpath", label: "UCPath result", display: { cases: [{ value: foundInUcpath, text: label }] } },
    { kind: "output", fieldPath: "row.notes", label: "Notes" },
  ]);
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

function fieldsAtPath(event: Observation, point: ObservedDataPointWire, value: DisplayValue,
  { field, historical }: { field: OperatorField; historical: boolean }) {
  const retained = value.state === "allowed" ? value.value : undefined;
  const values = value.state === "allowed" ? atPath(retained, field.fieldPath === value.key ? [] : field.fieldPath.slice(value.key.length + 1).split("."))
    : value.state === "redacted" && field.fieldPath === value.key ? [{ observed: "Redacted", order: [], address: [] }] : [];
  return values.flatMap<{ order: readonly number[]; field: ObservedOperatorField }>(({ observed, order, address }) => {
    if (typeof observed !== "string" && typeof observed !== "number" && typeof observed !== "boolean") return [];
    if (value.state === "allowed" && field.display !== undefined && historical) {
      return [{ order, field: unavailableDisplayField(point.direction, field.label, field.fieldPath) }];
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
  return event.points.flatMap(point => point.values.flatMap(value => project(point, value)));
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

function nativeIdentity(entry: RunLogScanEntry | ObservationScan) {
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
    kind: "note" as const,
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

function spanRow(entry: ObservationScan | Extract<RunLogScanEntry, { kind: "transaction-fenced" }>, sequence: number) {
  const { operatorFields: _operatorFields, presentationUnavailable: _presentationUnavailable, ...producer } = entry.producer;
  return {
    native: nativeIdentity(entry),
    logId: logIdOf(entry),
    sequence,
    at: entry.kind === "observed" ? entry.event.observedAt : entry.event.ts,
    attempt: entry.event.attempt,
    traceId: entry.event.traceId,
    spanPath: entry.event.spanPath,
    producer,
  };
}

export function observationRowOf(entry: ObservationScan, sequence: number) {
  return { kind: "observed" as const, ...spanRow(entry, sequence), points: entry.event.points };
}

function matchesManifest(artifact: ArtifactRef, files: CollectionArtifactOutput["files"]) {
  const bytes = canonicalJsonStringify({ files });
  return artifact.sha256 === sha256Hex(bytes) && artifact.bytes === Buffer.byteLength(bytes);
}

function singlePublication(file: GeneratedArtifact) {
  return file.state === "ready" && file.historyCoverage === "complete"
    && file.prepared === null && file.updates.length === 1 && file.versions.length === 1;
}

function matchesArchiveHead(head: GeneratedArtifact["head"], update: GeneratedArtifact["updates"][number]["record"]) {
  return head?.generation === 1 && head.lastOutboxId === update.outboxId && head.projectedAt === update.projectedAt;
}

function archivePublication(deps: RunDetailQueryDeps, runId: string) {
  const sinkId = `documents-file-${runId}`;
  const file = deps.canonical?.database.authority.generatedArtifacts.get(`sink:${sinkId}`);
  if (file?.sinkId !== sinkId || !singlePublication(file)) return undefined;
  const update = file.updates[0]?.record;
  const version = file.versions[0];
  if (update?.sourceRunId !== runId || update.sourceNodeId !== "worksheet-archives" || !isCrmArchive(update)
    || update.state !== "projected" || version?.state !== "verified" || !matchesArchiveHead(file.head, update)) return undefined;
  return { collection: CollectionArtifactOutputSchema.parse(update.payload.value), published: version.artifact, mediaType: file.mediaType };
}

function publishedArchivePaths(deps: RunDetailQueryDeps, runId: string) {
  const publication = archivePublication(deps, runId);
  if (publication === undefined) return undefined;
  const { collection, published, mediaType } = publication;
  const { artifact, files } = collection;
  if (files.some(member => member.artifact.mediaType !== "application/zip") || !matchesManifest(artifact, files)
    || published.mediaType !== artifact.mediaType || mediaType !== artifact.mediaType) return undefined;
  const original = canonicalJsonStringify(published) === canonicalJsonStringify(artifact);
  const destinations = original ? files : crmArchiveManifest(runId, collection).files;
  if (!matchesManifest(published, destinations)) return undefined;
  return new Map(files.map((file, index) => [file.relativePath, destinations[index].relativePath]));
}

function ownedArchiveField(field: ObservedOperatorField, event: Observation) {
  const origin = field.causal?.origin;
  const value = field.point.values[0];
  return value?.state === "allowed" && value.value === field.value && origin !== undefined
    && origin.runId === event.runId && origin.spanPath === event.spanPath && origin.attempt === event.attempt
    && origin.nodeId === event.nodeId && origin.taskId === event.taskId && origin.field === "worksheets"
    && nodeIdOfTaskSpanPath(event.spanPath) === event.nodeId;
}

export function archiveFields(deps: RunDetailQueryDeps, authority: RunRecord, event: Observation, fields: readonly ObservedOperatorField[]) {
  if (event.nodeId !== "worksheet-archives" || event.taskId !== ReadCrmWorksheetArchives.id
    || !event.taskId.startsWith(`workflow:${event.workflow}/`)) return fields;
  const { lifecycle, envelope } = authority;
  const done = lifecycle.state === "terminal" && lifecycle.outcome === "done" && !envelope.dryRun;
  if (!fields.some(field => field.point.field === "worksheets.relativePath")) return fields;
  const paths = done && event.attempt === envelope.attempt ? publishedArchivePaths(deps, envelope.runId) : undefined;
  return fields.flatMap<ObservedOperatorField>(field => {
    if (field.point.field !== "worksheets.relativePath") return [field];
    if (!done) return [];
    const label = "Archive path in Documents";
    const path = paths?.get(field.value);
    const value = field.point.values[0];
    if (path === undefined || value?.state !== "allowed" || !ownedArchiveField(field, event)) {
      return [unavailableDisplayField(field.direction, label, field.point.field, "Destination unavailable")];
    }
    return [{ ...field, label, value: path, point: { ...field.point, values: [{ ...value, value: path }] } }];
  });
}

export function logRowOf(entry: RunLogScanEntry, sequence: number,
  { dryRun = false, unreadLabels = [] }: { dryRun?: boolean; unreadLabels?: readonly string[] } = {}) {
  if (entry.kind === "note") return noteRow(entry, sequence, nativeIdentity(entry), logIdOf(entry));
  if (entry.kind === "transaction-fenced") return { kind: "transaction-fenced" as const, ...spanRow(entry, sequence) };
  return {
    kind: "observed" as const,
    ...spanRow(entry, sequence),
    points: entry.fields.map(({ point }) => point),
    displayFields: [...entry.fields.map(({ point: _point, ...field }) => dryRun && containsDryRunSample(field.value)
      ? { ...field, label: `dry-run sample: ${field.label}` } : field),
    ...unreadLabels.map(label => ({ direction: "read" as const, label, unread: true as const }))],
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
