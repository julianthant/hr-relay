import type { StepOmissions } from "../../../models/workflow/step-omission.js";
import { jsonLeafPaths, readTaskEvidence } from "./task-upstream.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import type { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { z } from "zod";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { DataObservationOrigin, DataObservationOrigins } from "../../../models/events/data-observation-origin.js";
import { readObservationPath, observationLeafPaths, resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { Clock } from "../../../rules/time/clock.js";
import {
  ContractFieldPathSchema,
} from "../../../models/task/task-contract.js";
import type { ProvenancePolicy } from "../../../models/task/task-contract.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import {
  TaskExecutionIdentitySchema, TaskUpstreamCheckpointEvidenceSchema, DataPointSchema,
  RecordedDataPointSchema,
  TaskProvenanceResultSchema,
} from "../../../rules/workflow/task-provenance.js";
import type {
  DataPoint,
  RecordedDataPoint,
  TaskProvenanceResult,
} from "../../../rules/workflow/task-provenance.js";
import { FactProvenanceSchema } from "../../../models/workflow/checkpoint.js";
import type { FactProvenance } from "../../../models/workflow/checkpoint.js";
import type { TransactionOutcome } from "../../../rules/write-safety/write-safety.js";

type ParsedDataPoint = z.output<typeof DataPointSchema>;

export type RecordedDataBatch = Readonly<{
  readonly recordedAt: string;
  readonly points: readonly RecordedDataPoint[];
}>;

export type TaskProvenanceCollector = Readonly<{
  readonly recordData: (point: DataPoint | readonly DataPoint[]) => void;
  readonly finalizeRead: (output: unknown) => TaskProvenanceResult;
}>;

export type TaskProvenanceCollectorInput = Readonly<{
  readonly descriptor: AnyWorkflowDescriptor;
  readonly schemaReader?: EvidenceSchemaReader;
  readonly execution: z.input<typeof TaskExecutionIdentitySchema>;
  readonly upstreamEvidence: z.input<typeof TaskUpstreamCheckpointEvidenceSchema>;
  readonly clock: Clock;
  readonly canonicalInput?: JsonValue;
  readonly stepOmissions?: StepOmissions;
  readonly references?: readonly string[];
  readonly continuation?: AuthenticatedRunContinuation;
  readonly observationSpanPath?: string;

  readonly onRecord: (batch: RecordedDataBatch) => void;
}>;

export { checkpointFacts, jsonLeafPaths } from "./task-upstream.js";

export function transactionCheckpointProvenance(outcome: TransactionOutcome, observedAt: string): readonly FactProvenance[] {
  const instant = IsoInstantSchema.parse(observedAt);
  return jsonLeafPaths(JsonValueSchema.parse(outcome)).map(path => FactProvenanceSchema.parse({
    path, source: outcome.proofSource === "operator-attestation" ? "operator" : "live",
    observedAt: instant, originalObservedAt: instant,
  }));
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

function readPath(value: JsonValue, path: string): JsonValue {
  let current: JsonValue = value;
  for (const segment of path.split(".")) {
    if (current === null || isJsonArray(current) || typeof current !== "object") {
      throw new Error(`task provenance path ${path} traverses a non-object at ${segment}`);
    }
    const next = current[segment];
    if (next === undefined) throw new Error(`task provenance path ${path} does not exist in the output`);
    current = next;
  }
  return current;
}

function pointValueAtLeaf(point: ParsedDataPoint, leafPath: string): JsonValue {
  if (point.field === leafPath) return point.value;
  if (!leafPath.startsWith(`${point.field}.`)) {
    throw new Error(`recorded field ${point.field} does not cover output field ${leafPath}`);
  }
  return readPath(point.value, leafPath.slice(point.field.length + 1));
}

export function sourceFor(path: string, policy: ProvenancePolicy): "live" | "derived" {
  const matching = (policy.byField ?? [])
    .filter((entry) => path === entry.path || path.startsWith(`${entry.path}.`))
    .sort((left, right) => right.path.length - left.path.length)[0];
  return matching?.source ?? policy.default;
}

function oldestOriginalObservation(provenance: readonly FactProvenance[]): string {
  const oldest = [...provenance].sort((left, right) =>
    Date.parse(left.originalObservedAt) - Date.parse(right.originalObservedAt))[0];
  if (oldest === undefined) throw new Error("derived task provenance requires at least one upstream fact");
  return oldest.originalObservedAt;
}

type Collection = ReturnType<typeof readTaskEvidence> & {
  input: TaskProvenanceCollectorInput;
  points: Map<string, RecordedDataPoint>;
  finalized: boolean;
};

function originsFor({ input, execution, points, evidence }: Collection, point: ParsedDataPoint): DataObservationOrigins | undefined {
  const spanPath = input.observationSpanPath;
  const aliases = (point.aliases ?? []).map(alias => {
    const target = readObservationPath(point.value, alias.path);
    let source: JsonValue;
    let originAt: ((path: readonly (string | number)[]) => DataObservationOrigin) | undefined;
    if (alias.source.kind === "local") {
      const local = points.get(alias.source.field);
      if (local === undefined) throw new Error("observation alias source is not a prior local point");
      source = readObservationPath(local.value, alias.source.path);
      originAt = path => {
        if (spanPath === undefined) throw new Error("observation alias source local span unavailable");
        return resolveObservationOrigin({ ...execution, spanPath }, local, path);
      };
    } else {
      const nodeId = alias.source.nodeId;
      const checkpoint = evidence.checkpoints.find(row => row.nodeId === nodeId);
      if (checkpoint === undefined) throw new Error("observation alias source is not an admitted dependency");
      source = readObservationPath(checkpoint.output.value, alias.source.path);
      originAt = checkpoint.assertion !== undefined ? undefined : path => {
        const origin = checkpoint.observationOrigins?.find(entry => canonicalJsonStringify(entry.path) === canonicalJsonStringify(path))?.origin;
        if (origin === undefined) throw new Error(`observation alias source checkpoint ${checkpoint.nodeId} origin unavailable`);
        return origin;
      };
    }
    if (canonicalJsonStringify(source) !== canonicalJsonStringify(target)) throw new Error("observation alias contradicts its exact source value");
    return { ...alias, originAt };
  });
  for (let index = 0; index < aliases.length; index++) for (let other = index + 1; other < aliases.length; other++) {
    const a = aliases[index].path, b = aliases[other].path;
    if (a.every((part, i) => part === b[i]) || b.every((part, i) => part === a[i])) throw new Error("observation alias targets overlap");
  }
  if (spanPath === undefined || aliases.length === 0) return undefined;
  const origins = observationLeafPaths(point.value).flatMap(path => {
    const alias = aliases.find(alias => alias.path.every((part, index) => path[index] === part));
    if (alias?.originAt === undefined) return [];
    const origin = alias.originAt([...alias.source.path, ...path.slice(alias.path.length)]);
    return canonicalJsonStringify(origin) === canonicalJsonStringify(resolveObservationOrigin({ ...execution, spanPath }, point, path))
      ? [] : [{ path: [...path], origin }];
  });
  return origins.length === 0 ? undefined : origins;
}

function recordData(collection: Collection, pointInput: DataPoint | readonly DataPoint[]): void {
  const { input, execution, points, finalized } = collection;
  if (finalized) throw new Error(`task ${execution.taskId} cannot record provenance after finalization`);
  const batch = Array.isArray(pointInput) ? pointInput : [pointInput];
  if (batch.length === 0) throw new Error(`task ${execution.taskId} recordData batch cannot be empty`);
  const recordedAt = IsoInstantSchema.parse(input.clock.now().toISOString());
  const recorded: RecordedDataPoint[] = [];
  for (const candidate of batch) {
    const point = DataPointSchema.parse(candidate);
    const existing = points.get(point.field);
    if (existing !== undefined) {
      const same = existing.direction === point.direction
        && canonicalJsonStringify(existing.value) === canonicalJsonStringify(point.value);
      if (same) throw new Error(`task ${execution.taskId} recorded field ${point.field} twice`);
      throw new Error(`task ${execution.taskId} recorded contradictory values for field ${point.field}`);
    }
    const overlapping = [...points.keys()].find((field) =>
      field.startsWith(`${point.field}.`) || point.field.startsWith(`${field}.`));
    if (overlapping !== undefined) {
      throw new Error(`task ${execution.taskId} recorded overlapping fields ${overlapping} and ${point.field}`);
    }
    const origins = originsFor(collection, point);
    const stored = RecordedDataPointSchema.parse({ ...point, execution, recordedAt, ...(origins === undefined ? {} : { origins }) });
    points.set(point.field, stored);
    recorded.push(stored);
  }
  input.onRecord(Object.freeze({ recordedAt, points: Object.freeze(recorded) }));
}

function finalizeRead(collection: Collection, outputInput: unknown): TaskProvenanceResult {
  const { execution, points, node, upstream } = collection;
  if (collection.finalized) throw new Error(`task ${execution.taskId} provenance was already finalized`);
  collection.finalized = true;
  const output = JsonValueSchema.parse(node.uses.output.parse(outputInput));
  const leaves = jsonLeafPaths(output).map((path) => ContractFieldPathSchema.parse(path));
  const recorded = Object.freeze([...points.values()]);
  if (recorded.length === 0) throw new Error(`task ${execution.taskId} recorded no provenance points`);
  for (const point of recorded) {
    const outputValue = readPath(output, point.field);
    if (canonicalJsonStringify(outputValue) !== canonicalJsonStringify(point.value)) {
      throw new Error(`task ${execution.taskId} recorded value for ${point.field} contradicts its parsed output`);
    }
  }

  const provenance = leaves.map((path) => {
    const covering = recorded
      .filter((point) => path === point.field || path.startsWith(`${point.field}.`))
      .sort((left, right) => right.field.length - left.field.length)[0];
    if (covering === undefined) {
      throw new Error(`task ${execution.taskId} has no recorded provenance for output field ${path}`);
    }
    if (covering.direction !== "read") {
      throw new Error(`task ${execution.taskId} output field ${path} is covered by a ${covering.direction} point`);
    }
    const outputValue = readPath(output, path);
    const recordedValue = pointValueAtLeaf(covering, path);
    if (canonicalJsonStringify(outputValue) !== canonicalJsonStringify(recordedValue)) {
      throw new Error(`task ${execution.taskId} recorded value for ${path} contradicts its parsed output`);
    }
    const source = sourceFor(path, node.uses.provenance);
    if (source === "derived" && node.dependsOn.length === 0) {
      throw new Error(`task ${execution.taskId} derived output field ${path} has no declared upstream dependencies`);
    }
    return FactProvenanceSchema.parse({
      path,
      source,
      observedAt: covering.recordedAt,
      originalObservedAt: source === "live"
        ? covering.recordedAt
        : oldestOriginalObservation(upstream),
    });
  });
  return TaskProvenanceResultSchema.parse({ points: recorded, provenance });
}

export function createTaskProvenanceCollector(input: TaskProvenanceCollectorInput): TaskProvenanceCollector {
  const collection: Collection = { input, ...readTaskEvidence(input), points: new Map(), finalized: false };
  return Object.freeze({
    recordData: (point: DataPoint | readonly DataPoint[]) => recordData(collection, point),
    finalizeRead: (output: unknown) => finalizeRead(collection, output),
  });
}
