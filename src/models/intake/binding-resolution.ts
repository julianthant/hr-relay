import type { BindingResolution, ColumnBinding, ColumnMapping, DetectedColumn } from "./mapping.js";
import type { IntakeProjection } from "./projection.js";

type ParseResolution = (value: BindingResolution) => BindingResolution;

function resolveColumn(
  binding: ColumnBinding, column: DetectedColumn,
  saved: ColumnMapping["columns"][number] | undefined, duplicated: ReadonlySet<string>,
): BindingResolution {
  if (duplicated.has(column.normalizedHeader)) {
    return {
      state: "confirmation-required",
      targetFieldId: binding.targetFieldId,
      sourceColumnId: column.sourceColumnId,
      header: column.header,
      reason: "duplicate-header",
    };
  }
  if (saved !== undefined && saved.currentIndex !== column.currentIndex) {
    return {
      state: "confirmation-required",
      targetFieldId: binding.targetFieldId,
      sourceColumnId: column.sourceColumnId,
      header: column.header,
      reason: "column-moved",
      movedFrom: saved.currentIndex,
      movedTo: column.currentIndex,
    };
  }
  return {
    state: "held",
    targetFieldId: binding.targetFieldId,
    sourceColumnId: column.sourceColumnId,
    header: column.header,
  };
}

function duplicateHeaders(detected: readonly DetectedColumn[]) {
  return new Set(
    detected
      .filter((column) => detected.some((other) =>
        other !== column && other.normalizedHeader === column.normalizedHeader))
      .map((column) => column.normalizedHeader),
  );
}

export function resolveBindings(
  mapping: ColumnMapping, detected: readonly DetectedColumn[], projection: IntakeProjection, parse: ParseResolution,
): BindingResolution[] {
  const byId = new Map(detected.map((column) => [column.sourceColumnId, column]));
  const duplicated = duplicateHeaders(detected);
  const savedById = new Map(mapping.columns.map((column) => [column.sourceColumnId, column]));

  return mapping.bindings.map(binding => {
    const saved = savedById.get(binding.sourceColumnId);
    const savedHeader = saved?.header ?? "(unknown column)";
    const target = projection.target(binding.targetFieldId);
    if (target === undefined) {
      return parse({
        state: "unbound",
        targetFieldId: binding.targetFieldId,
        reason: "target-absent",
        savedHeader,
        message: `saved mapping binds ${binding.targetFieldId}, which this workflow no longer accepts — re-map`,
      });
    }
    if (target.canonicalFieldId !== binding.canonicalFieldId) {
      return parse({
        state: "unbound",
        targetFieldId: binding.targetFieldId,
        reason: "canonical-changed",
        savedHeader,
        message:
          `saved mapping bound ${binding.targetFieldId} as ${binding.canonicalFieldId}, `
          + `but it is now ${target.canonicalFieldId} — re-map`,
      });
    }

    const column = byId.get(binding.sourceColumnId);
    if (column === undefined) {
      return parse({
        state: "unbound",
        targetFieldId: binding.targetFieldId,
        reason: "column-absent",
        savedHeader,
        message:
          `saved mapping bound ${binding.targetFieldId} to column "${savedHeader}", `
          + "which is no longer present — re-map",
      });
    }
    return parse(resolveColumn(binding, column, saved, duplicated));
  });
}
