import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { type RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import { observationLeafPaths, readObservationPath, resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { SpanEventWire } from "../../../models/events/span-wire.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";


type Observation = Extract<SpanEventWire, { t: "data.observed" }>;
type Origins = NonNullable<RunCheckpointRecord["observationOrigins"]>;

function collectPoints(event: Observation, retainedOrigins: Origins, observed: Set<string>) {
  for (const point of event.points) {
    const field = point.field.split(".");
    const origins = new Map((point.origins ?? []).map(entry => [canonicalJsonStringify(entry.path), entry.origin]));
    const paths = point.values.flatMap((value): readonly (readonly (string | number)[])[] => {
      if (value.key !== point.field && !value.key.startsWith(`${point.field}.`)) throw new Error("delegation-observation-event-mismatch");
      const path = value.key === point.field ? [] : value.key.slice(point.field.length + 1).split(".");
      if (value.rawValue !== undefined) return observationLeafPaths(JsonValueSchema.parse(value.rawValue), path);
      if (value.state === "allowed") return observationLeafPaths(JsonValueSchema.parse(value.value), path);
      const retained = (point.origins ?? []).filter(entry => path.every((part, index) => part === entry.path[index]));
      return retained.length === 0 ? [path] : retained.map(entry => entry.path);
    });
    const addresses = new Set(paths.map(path => canonicalJsonStringify(path)));
    const expected = new Set(retainedOrigins.filter(entry => field.every((part, index) => part === entry.path[index]))
      .map(entry => canonicalJsonStringify(entry.path.slice(field.length))));
    if (expected.size !== addresses.size || addresses.size !== paths.length || [...expected].some(path => !addresses.has(path))
      || [...origins.keys()].some(path => !addresses.has(path))) continue;
    for (const path of paths) {
      const origin = origins.get(canonicalJsonStringify(path)) ?? resolveObservationOrigin(event, { field: point.field }, path);
      observed.add(canonicalJsonStringify([[...field, ...path],origin]));
    }
  }
}

function observedPaths(repositories: AuthorityRepositories, checkpoint: RunCheckpointRecord, origins: Origins,
  { taskId, traceId }: { taskId: string; traceId: RunRecord["envelope"]["traceId"] }) {
  const observed = new Set<string>();
  let after = 0;
  for (;;) {
    const page = repositories.timelineEvents.page({ runId: checkpoint.runId, after, limit: 1000 });
    for (const record of page) {
      if (record.payload.kind !== "span" || record.payload.event.t !== "data.observed") continue;
      const event = record.payload.event;
      const taskAttempt = Number(event.spanPath.split(".").at(-1));
      if (event.nodeId === checkpoint.nodeId && event.taskId === taskId && event.attempt === checkpoint.attempt
        && Number.isSafeInteger(taskAttempt) && taskAttempt > 0
        && event.spanPath === taskSpanPath(traceId, checkpoint.nodeId, taskAttempt, checkpoint.claimGeneration)) {
        collectPoints(event, origins, observed);
      }
    }
    if (page.length < 1000) break;
    const last = page.at(-1);
    if (last === undefined) throw new Error("delegation-observation-page-unavailable");
    after = last.cursor;
  }
  return observed;
}

type ObservationSource = { repositories: AuthorityRepositories; descriptor: AnyWorkflowDescriptor; checkpoint: RunCheckpointRecord;
  schemaReader: EvidenceSchemaReader | undefined; allowed: Set<string>; nodes: ReturnType<typeof descriptorRuntimeNodes> };

function producerCheckpoints({ repositories, descriptor, checkpoint, schemaReader, allowed, nodes }: ObservationSource, origin: Origins[number]["origin"]) {
  const producer = repositories.runs.get(origin.runId), source = nodes.find(node => node.id === origin.nodeId);
  if (producer !== undefined && producer.envelope.workflow !== checkpoint.workflowId) throw new Error("delegation-observation-child-result-origin-unavailable");
  if (!allowed.has(origin.nodeId) || source?.kind !== "task" || source.uses.id !== origin.taskId || producer === undefined
    || producer.envelope.workflow !== checkpoint.workflowId || producer.envelope.itemId !== checkpoint.itemId
    || producer.envelope.attempt !== origin.attempt || producer.envelope.contractFingerprint !== descriptor.contractFingerprint) throw new Error("delegation-observation-producer-mismatch");
  return matchingCheckpoints({ repositories, descriptor, checkpoint, schemaReader }, origin, source);
}

function matchingCheckpoints({ repositories, descriptor, checkpoint, schemaReader }: Omit<ObservationSource, "allowed" | "nodes">,
  origin: Origins[number]["origin"], source: Extract<RuntimeFlowNode, { kind: "task" }>) {
  const outputSchemaHash = deriveSchemaHash(source.uses.output,"output"), implFingerprint = taskImplFingerprint(source.uses);
  return repositories.runCheckpoints.listByAttempt(checkpoint.workflowId, checkpoint.itemId, origin.nodeId, origin.attempt)
    .filter(candidate => candidate.runId === origin.runId && candidate.contractFingerprint === descriptor.contractFingerprint
      && (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(candidate) }, candidate, candidate.output.schemaHash, outputSchemaHash) ?? candidate.output.schemaHash) === outputSchemaHash && candidate.implFingerprint === implFingerprint)
    .map(checkpoint => ({ checkpoint, origins: new Set((checkpoint.observationOrigins ?? []).map(value => canonicalJsonStringify([value.path,value.origin]))) }));
}

export function authenticateObservationOrigins(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, checkpoint: RunCheckpointRecord, schemaReader?: EvidenceSchemaReader): void {
  if (checkpoint.observationOrigins === undefined) return;
  const nodes = descriptorRuntimeNodes(descriptor), node = nodes.find(node => node.id === checkpoint.nodeId);
  const run = repositories.runs.get(checkpoint.runId);
  if (node?.kind !== "task" || run === undefined) throw new Error("delegation-observation-source-unavailable");
  const allowed = new Set<string>();
  const visit = (id: string): void => {
    if (allowed.has(id)) return;
    allowed.add(id);
    const source = nodes.find(node => node.id === id);
    for (const dependency of source?.dependsOn ?? []) visit(dependency);
  };
  visit(node.id);
  const observed = observedPaths(repositories, checkpoint, checkpoint.observationOrigins, { taskId: node.uses.id, traceId: run.envelope.traceId });
  const checkpointsByProducer = new Map<string, readonly Readonly<{ checkpoint: RunCheckpointRecord; origins: ReadonlySet<string> }>[]>();
  for (const entry of checkpoint.observationOrigins) {
    const { origin } = entry;
    if (!observed.has(canonicalJsonStringify([entry.path,origin]))) throw new Error("delegation-observation-event-mismatch");
    const key = canonicalJsonStringify([origin.runId,origin.nodeId,origin.taskId,origin.attempt]);
    let candidates = checkpointsByProducer.get(key);
    if (candidates === undefined) {
      candidates = producerCheckpoints({ repositories, descriptor, checkpoint, schemaReader, allowed, nodes }, origin);
      checkpointsByProducer.set(key, candidates);
    }
    const sourcePath = [...origin.field.split("."),...origin.path], sourceIdentity = canonicalJsonStringify([sourcePath,origin]);
    if (!candidates.some(candidate => candidate.origins.has(sourceIdentity)
      && canonicalJsonStringify(readObservationPath(candidate.checkpoint.output.value, sourcePath))
        === canonicalJsonStringify(readObservationPath(checkpoint.output.value, entry.path)))) throw new Error("delegation-observation-checkpoint-mismatch");
  }
}
