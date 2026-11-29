
import type { TaskId } from "../../rules/identity/ids.js";
import type { RecordedDataPoint } from "../../rules/workflow/task-provenance.js";
import type { RunInputStorage } from "../../models/run/record.js";
import { createCanaryEvidenceRedactor } from "../runs/start/protected-input.js";
import { observationLeafPaths, resolveObservationOrigin } from "../../models/events/data-observation-origin.js";
import {
  evidenceLeaves,
  redactObservedEvidenceLeaf,
} from "../../models/trust/evidence-classification.js";
import { ObservedDataPointSchema } from "./span-emitter.js";
import type { ObservedDataPoint } from "./span-emitter.js";

// Recorded field paths belong to the producing task output contract for validation and redaction.
export function redactObservedDataPoints(
  taskId: TaskId,
  points: readonly RecordedDataPoint[],
  context?: Readonly<{ runInput: RunInputStorage; spanPath: string }>,
): readonly ObservedDataPoint[] {
  if (points.length === 0) {
    throw new Error(`task ${taskId} produced an empty observed-data batch; an emission describes an observation`);
  }
  const protect = createCanaryEvidenceRedactor(context?.runInput);
  const scope = { kind: "task-output", taskId } as const;
  return Object.freeze(points.map(point => {
    const origins = [...(point.origins ?? [])];
    const explicit = new Set(origins.map(entry => JSON.stringify(entry.path)));
    const values = evidenceLeaves(point.value, point.field).map(leaf => {
      const observed = redactObservedEvidenceLeaf(scope, leaf);
      const projected = protect(observed);
      if (projected !== observed && context !== undefined) {
        const prefix = leaf.path === point.field ? [] : leaf.path.slice(point.field.length + 1).split(".");
        // Redacted aggregates still need their leaf addresses to authenticate delegation prerequisites.
        for (const path of observationLeafPaths(leaf.value, prefix)) {
          if (path.length === prefix.length || explicit.has(JSON.stringify(path))) continue;
          origins.push({ path: [...path], origin: resolveObservationOrigin({ ...point.execution, spanPath: context.spanPath }, { field: point.field }, path) });
        }
      }
      return projected;
    });
    return Object.freeze(ObservedDataPointSchema.parse({
      direction: point.direction,
      field: point.field,
      ...(origins.length === 0 && point.origins === undefined ? {} : { origins }),
      values,
    }));
  }));
}
