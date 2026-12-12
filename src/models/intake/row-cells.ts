import { z } from "zod";
import { WorkflowIdSchema, type IntakeTargetFieldId } from "../../rules/identity/ids.js";
import { retainLocalEvidenceValue } from "../../rules/redaction/redaction.js";
import { CANONICAL_FIELDS } from "../fields/registry.js";
import { isCellCoercionError, type CellLocation } from "../fields/cell-coercion.js";
import { deriveRowRejectId } from "../../rules/intake/row-validation-identity.js";
import { RowRejectSchema, type RowReject } from "./manifest.js";
import type { IntakeTarget } from "./projection.js";
import type { IntakeValidationInput } from "./validate.js";

interface MutableJsonObject {
  [key: string]: unknown;
}

function isMutableJsonObject(value: unknown): value is MutableJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setAtPath(target: MutableJsonObject, path: readonly string[], value: unknown): void {
  const [head, ...rest] = path;
  if (rest.length === 0) {
    target[head] = value;
    return;
  }
  const existing = target[head];
  const child: MutableJsonObject = isMutableJsonObject(existing) ? existing : {};
  target[head] = child;
  setAtPath(child, rest, value);
}

type CellCoercion =
  | { readonly coerced: true; readonly value: unknown }
  | { readonly coerced: false; readonly reason: string };

function attemptCoercion(
  coerce: (raw: string, location: CellLocation) => unknown,
  raw: string,
  location: CellLocation,
): CellCoercion {
  try {
    return { coerced: true, value: coerce(raw, location) };
  } catch (error) {
    if (!isCellCoercionError(error)) throw error;
    return { coerced: false, reason: error.reason };
  }
}

export function boundaryIssues(error: z.ZodError): { path: (string | number)[]; code: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => (typeof segment === "symbol" ? String(segment) : segment)),
    code: issue.code,
    message: issue.message,
  }));
}

export function prepareCells(input: IntakeValidationInput) {
  const workflow = WorkflowIdSchema.parse(input.workflow);
  const columnsById = new Map(input.detected.map((column) => [column.sourceColumnId, column]));
  const bindingByTarget = new Map(input.bindings.map((binding) => [binding.targetFieldId, binding]));
  const constants = input.constants ?? [];
  const correctionsByRow = new Map<number, Map<IntakeTargetFieldId, string>>();
  for (const correction of input.corrections ?? []) {
    const forRow = correctionsByRow.get(correction.sourceRow) ?? new Map<IntakeTargetFieldId, string>();
    forRow.set(correction.field, correction.correctedValue);
    correctionsByRow.set(correction.sourceRow, forRow);
  }
  const unsatisfiedRequired = input.projection.targets.filter((target) =>
    target.required
    && !bindingByTarget.has(target.targetFieldId)
    && !constants.some((constant) => constant.targetFieldId === target.targetFieldId));
  return { input, workflow, columnsById, bindingByTarget, constants, correctionsByRow, unsatisfiedRequired };
}

type CellPlan = ReturnType<typeof prepareCells>;

function readCell(target: IntakeTarget, row: { sourceRow: number; cells: readonly string[] }, plan: CellPlan, assembled: MutableJsonObject) {
  const { input, workflow, bindingByTarget, columnsById, correctionsByRow } = plan;
  const { sourceRow, cells } = row;
  const binding = bindingByTarget.get(target.targetFieldId);
  if (binding === undefined) return;
  const column = columnsById.get(binding.sourceColumnId);
  if (column === undefined) {
    throw new Error(
      `intake validation cannot proceed: ${target.targetFieldId} is bound to a column that is not in this file`,
    );
  }

  const field = CANONICAL_FIELDS[target.canonicalFieldId];
  const corrected = correctionsByRow.get(sourceRow)?.get(target.targetFieldId);
  const raw = corrected ?? cells[column.currentIndex] ?? "";
  const location: CellLocation = {
    workflow,
    readAt: input.readAt,
    sourceRow,
    header: column.header,
    targetFieldId: target.targetFieldId,
  };
  const columnRef = { sourceColumnId: column.sourceColumnId, header: column.header };

  if (!target.required && raw.trim().length === 0) return;

  const attempt = attemptCoercion(field.coerce, raw, location);
  const result = attempt.coerced ? field.schema.safeParse(attempt.value) : attempt;
  if ("success" in result && result.success) {
    setAtPath(assembled, target.targetFieldId.split("."), result.data);
    return;
  }
  const kind = "reason" in result ? "cell-coercion" : "field-schema";
  return RowRejectSchema.parse({
    rejectId: deriveRowRejectId({ sourceSha256: input.sourceSha256, sourceRow, kind, subject: target.targetFieldId }),
    sourceRow, code: kind, kind, field: target.targetFieldId, column: columnRef,
    raw: retainLocalEvidenceValue(field.classification, field.redactTransform, raw),
    ...("reason" in result
      ? { reason: `${result.reason} (${field.label})` }
      : { issues: boundaryIssues(result.error), reason: `${field.label} did not satisfy its canonical schema` }),
  });
}

export function assembleRow(plan: CellPlan, sourceRow: number, cells: readonly string[]) {
  const { input, constants, unsatisfiedRequired } = plan;
  const rejected: RowReject[] = [];
  if (unsatisfiedRequired.length > 0) {
    for (const target of unsatisfiedRequired) {
      rejected.push(RowRejectSchema.parse({
        rejectId: deriveRowRejectId({
          sourceSha256: input.sourceSha256,
          sourceRow,
          kind: "unmapped-required",
          subject: target.targetFieldId,
        }),
        sourceRow,
        code: "unmapped-required",
        kind: "unmapped-required",
        field: target.targetFieldId,
        reason: `required field ${target.label} has no column bound and no run value supplied`,
      }));
    }
    return { rejected, assembled: {} };
  }
  const assembled: MutableJsonObject = {};
  for (const constant of constants) {
    setAtPath(assembled, constant.targetFieldId.split("."), constant.value);
  }
  for (const target of input.projection.targets) {
    const reject = readCell(target, { sourceRow, cells }, plan, assembled);
    if (reject !== undefined) rejected.push(reject);
  }
  return { rejected, assembled };
}
