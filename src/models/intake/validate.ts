import { assembleRow, boundaryIssues, prepareCells } from "./row-cells.js";
import { z } from "zod";
import { JsonValueSchema, canonicalJsonStringify, type JsonValue } from "../../rules/validation/canonical-json.js";
import {
  ItemIdSchema,
  type IntakeTargetFieldId,
  type ItemId,
  type RowRejectId,
} from "../../rules/identity/ids.js";
import { deriveRowRejectId, intakeInputHash } from "../../rules/intake/row-validation-identity.js";
import { RowRejectSchema, type RowReject } from "./manifest.js";
import type { ColumnBinding, DetectedColumn } from "./mapping.js";
import type { IntakeProjection } from "./projection.js";

export interface IntakeValidationInput {
  readonly workflow: string;
  readonly sourceSha256: string;
  readonly projection: IntakeProjection;
  readonly detected: readonly DetectedColumn[];
  readonly bindings: readonly ColumnBinding[];
  readonly rows: readonly (readonly string[])[];
  readonly constants?: readonly { targetFieldId: IntakeTargetFieldId; value: JsonValue }[];
  readonly corrections?: readonly { sourceRow: number; field: IntakeTargetFieldId; correctedValue: string }[];
  readonly excludedRows?: readonly number[];
  readonly readAt: string;
  readonly deriveItemId: (parsedInput: JsonValue) => ItemId;
}

export interface ValidatedRow {
  readonly sourceRow: number;
  readonly itemId: ItemId;
  readonly inputHash: string;
  readonly parsedInput: JsonValue;
}

export interface IntakeValidationResult {
  readonly valid: readonly ValidatedRow[];
  readonly rejected: readonly RowReject[];
  readonly currentRejects: ReadonlyMap<number, readonly RowRejectId[]>;
  readonly excluded: readonly number[];
}

function workflowReject(input: IntakeValidationInput, sourceRow: number, error: z.ZodError, bindingByTarget: ReturnType<typeof prepareCells>["bindingByTarget"]) {
  const issues = boundaryIssues(error);
  const rootIssues = issues.filter((issue) => issue.path.length === 0);
  const boundPaths = [...bindingByTarget.keys()].sort((left, right) => left.localeCompare(right));
  if (rootIssues.length > 0 && boundPaths.length >= 2) {
    return RowRejectSchema.parse({
      rejectId: deriveRowRejectId({
        sourceSha256: input.sourceSha256,
        sourceRow,
        kind: "cross-field",
        subject: boundPaths.join(","),
      }),
      sourceRow,
      code: "cross-field",
      kind: "cross-field",
      paths: boundPaths,
      issues: rootIssues,
      reason: rootIssues.map((issue) => issue.message).join("; "),
    });
  } else {
    const first = issues[0];
    return RowRejectSchema.parse({
      rejectId: deriveRowRejectId({
        sourceSha256: input.sourceSha256,
        sourceRow,
        kind: "workflow-schema",
        subject: first.path.join(".") || "<root>",
      }),
      sourceRow,
      code: "workflow-schema",
      kind: "workflow-schema",
      path: first.path,
      issues,
      reason: issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; "),
    });
  }
}

function rejectCollisions(valid: ValidatedRow[], input: IntakeValidationInput, addReject: (sourceRow: number, reject: RowReject) => void) {
  const byItemId = new Map<string, ValidatedRow[]>();
  for (const row of valid) byItemId.set(row.itemId, [...(byItemId.get(row.itemId) ?? []), row]);
  const collided = new Set<number>();
  for (const [itemId, rows] of byItemId) {
    if (rows.length < 2) continue;
    const collidingSourceRows = rows.map((row) => row.sourceRow).sort((left, right) => left - right);
    for (const row of rows) {
      collided.add(row.sourceRow);
      addReject(row.sourceRow, RowRejectSchema.parse({
        rejectId: deriveRowRejectId({
          sourceSha256: input.sourceSha256,
          sourceRow: row.sourceRow,
          kind: "duplicate-identity",
          subject: itemId,
        }),
        sourceRow: row.sourceRow,
        code: "duplicate-identity",
        kind: "duplicate-identity",
        itemId: ItemIdSchema.parse(itemId),
        collidingSourceRows,
        reason: `source rows ${collidingSourceRows.join(", ")} describe the same item`,
      }));
    }
  }

  return valid.filter(row => !collided.has(row.sourceRow));
}

export function validateIntakeRows(input: IntakeValidationInput): IntakeValidationResult {
  const plan = prepareCells(input);
  const excluded = [...new Set(input.excludedRows ?? [])].sort((left, right) => left - right);
  const excludedSet = new Set(excluded);
  const rejected: RowReject[] = [];
  const currentRejects = new Map<number, RowRejectId[]>();
  const valid: ValidatedRow[] = [];

  const addReject = (sourceRow: number, reject: RowReject): void => {
    rejected.push(reject);
    currentRejects.set(sourceRow, [...(currentRejects.get(sourceRow) ?? []), reject.rejectId]);
  };

  for (const [index, cells] of input.rows.entries()) {
    const sourceRow = index + 1;
    if (excludedSet.has(sourceRow)) continue;

    const { rejected: failures, assembled } = assembleRow(plan, sourceRow, cells);
    for (const failure of failures) addReject(sourceRow, failure);
    if (failures.length > 0) continue;
    const wholeInput = input.projection.inputSchema.safeParse(assembled);
    if (!wholeInput.success) {
      addReject(sourceRow, workflowReject(input, sourceRow, wholeInput.error, plan.bindingByTarget));
      continue;
    }

    const parsedInput = JsonValueSchema.parse(JSON.parse(canonicalJsonStringify(wholeInput.data)));
    valid.push({
      sourceRow,
      itemId: ItemIdSchema.parse(input.deriveItemId(parsedInput)),
      inputHash: intakeInputHash(parsedInput),
      parsedInput,
    });
  }

  return {
    valid: rejectCollisions(valid, input, addReject),
    rejected,
    currentRejects,
    excluded,
  };
}
