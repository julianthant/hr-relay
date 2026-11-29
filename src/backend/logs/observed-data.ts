
import type { TaskId } from "../../rules/identity/ids.js";
import type { RecordedDataPoint } from "../../rules/workflow/task-provenance.js";
import type { RunInputStorage } from "../../models/run/record.js";
import { redactValue } from "../../rules/redaction/redaction.js";
import type { JsonValue } from "../../rules/validation/canonical-json.js";
import {
  evidenceLeaves,
  redactObservedEvidenceLeaf,
} from "../../models/trust/evidence-classification.js";
import { ObservedDataPointSchema } from "./span-emitter.js";
import type { ObservedDataPoint } from "./span-emitter.js";

function containsPrivateValue(value: JsonValue, privateValues: readonly string[]): boolean {
  if (typeof value === "string") return privateValues.some(secret => value.includes(secret));
  return value !== null && typeof value === "object" && Object.values(value).some(child => containsPrivateValue(child, privateValues));
}

// Recorded field paths belong to the producing task output contract for validation and redaction.
export function redactObservedDataPoints(
  taskId: TaskId,
  points: readonly RecordedDataPoint[],
  runInput?: RunInputStorage,
): readonly ObservedDataPoint[] {
  if (points.length === 0) {
    throw new Error(`task ${taskId} produced an empty observed-data batch; an emission describes an observation`);
  }
  const privateValues = runInput?.parsed.protectedBindings.flatMap(({ name, inputPath }) => {
    if (name !== "workStudyCanaryEid" && name !== "onboardingCanaryRosterRow") return [];
    const input = runInput.parsed.value;
    const value: unknown = input !== null && typeof input === "object" ? Reflect.get(input, inputPath) : undefined;
    if (typeof value !== "string" || value.length === 0) throw new Error(`protected input ${name} is absent`);
    return [value];
  }) ?? [];
  const scope = { kind: "task-output", taskId } as const;
  return Object.freeze(points.map((point) => Object.freeze(ObservedDataPointSchema.parse({
    direction: point.direction,
    field: point.field,
    ...(point.origins === undefined ? {} : { origins: point.origins }),
    values: evidenceLeaves(point.value, point.field).map(leaf => {
      const field = redactObservedEvidenceLeaf(scope, leaf);
      return privateValues.length > 0 && containsPrivateValue(leaf.value, privateValues)
        ? { key: field.key, ...redactValue("direct-identifier", "drop", leaf.value) }
        : field;
    }),
  }))));
}
