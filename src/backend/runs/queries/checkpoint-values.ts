import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { ContextDataSectionSchema } from "../../../models/dashboard/run-detail.js";
import { BrowserSystemIdSchema, NodeIdSchema } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { RunDetailDescriptorView } from "./run-detail-types.js";
import { typedMarkOf } from "./run-detail/typed-values.js";
import type { z } from "zod";

type ContextDataPayload = z.infer<typeof ContextDataSectionSchema>;
type ContextDataEntry = ContextDataPayload["entries"][number];

function isJsonRecord(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ScalarLookup =
  | { kind: "scalar"; value: string | number | boolean }
  | { kind: "absent" }
  | { kind: "not-scalar" };

export function scalarAtPath(output: JsonValue, fieldPath: string): ScalarLookup {
  let current: JsonValue = output;
  for (const part of fieldPath.split(".")) {
    if (!isJsonRecord(current) || !Object.hasOwn(current, part)) return { kind: "absent" };
    current = current[part]!;
  }
  if (isJsonRecord(current) && (current.kind === "profile" || current.kind === "protected-store" || current.kind === "test-data-local"
    || current.kind === "legacy-protected-input" || current.state === "withheld-protected-input")) {
    return { kind: "scalar", value: JSON.stringify(current) };
  }
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean"
    ? { kind: "scalar", value: current }
    : { kind: "not-scalar" };
}

type FactProvenanceWire = Pick<ContextDataEntry, "observedAt" | "source" | "correctedAt" | "assertedStep" | "typedMark">;

export function provenanceFor(run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, stored: RunCheckpointRecord, fieldPath: string): FactProvenanceWire {
  let best: RunCheckpointRecord["provenance"][number] | undefined;
  for (const point of stored.provenance) {
    const path = String(point.path);
    if (path !== fieldPath && !fieldPath.startsWith(path + ".")) continue;
    if (best === undefined || path.length > String(best.path).length) best = point;
  }
  const asserted = stored.assertion === undefined ? {} : {
    assertedStep: String(stored.assertion.step),
    ...(descriptor === undefined ? {} : { typedMark: typedMarkOf(run, descriptor, String(stored.assertion.step), { nodeId: String(stored.nodeId), fieldPath }) }),
  };
  if (best === undefined) return asserted;
  return {
    observedAt: best.observedAt,
    source: best.source,
    ...(best.correctedAt === undefined ? {} : { correctedAt: best.correctedAt }),
    ...asserted,
  };
}

type ContextDataOriginWire = Pick<ContextDataEntry, "origin" | "freshness">;

export function originOf(
  descriptor: RunDetailDescriptorView | undefined,
  nodeId: string,
  fieldPath: string,
): ContextDataOriginWire {
  const origin = descriptor?.dataOrigins?.find((entry) =>
    entry.nodeId === nodeId && (entry.role === undefined || entry.role === "task" || entry.role === "commit"));
  if (origin === undefined) return {};
  const bound = origin.freshness?.find((entry) => entry.fieldPath === fieldPath);
  return {
    origin: {
      nodeId: NodeIdSchema.parse(origin.nodeId),
      step: origin.step,
      dir: origin.dir,
      ...(origin.system === undefined ? {} : { system: BrowserSystemIdSchema.parse(origin.system) }),
    },
    ...(bound === undefined
      ? {}
      : { freshness: { maxAge: bound.maxAge, override: bound.override, feeds: origin.feeds.map((feed) => ({
        nodeId: NodeIdSchema.parse(feed.nodeId), label: feed.label,
      })) } }),
  };
}
