import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema,
  IntakeTargetFieldIdSchema,
  type Fingerprint,
  type IntakeTargetFieldId,
} from "../../rules/identity/ids.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { isSchemaPathFailure, resolveSchemaPath, type SchemaPathFailure } from "../validation/schema-path.js";
import { CanonicalFieldIdSchema, isFactoryDefinedCanonicalField } from "../fields/registry.js";
import type { CanonicalField } from "../fields/registry.js";

export const IntakeTargetSchema = z.strictObject({
  targetFieldId: IntakeTargetFieldIdSchema,
  canonicalFieldId: CanonicalFieldIdSchema,
  label: z.string().min(1),
  required: z.boolean(),
  schemaHash: FingerprintSchema,
});
export type IntakeTarget = z.infer<typeof IntakeTargetSchema>;

export interface IntakeProjection {
  readonly inputSchema: z.ZodType;
  readonly targets: readonly IntakeTarget[];
  readonly fingerprint: Fingerprint;
  readonly target: (id: IntakeTargetFieldId) => IntakeTarget | undefined;
}

function intakeTargetPathRefusal(targetFieldId: IntakeTargetFieldId, failure: SchemaPathFailure): string {
  if (failure.kind === "no-such-field") {
    return `intake projection target ${targetFieldId} names no field in the input schema `
      + `(${failure.at} is not among ${failure.known.join(", ")})`;
  }
  if (failure.kind === "divergent-across-union") {
    return `intake projection target ${targetFieldId} resolves to ${String(failure.members)} DIFFERENT schema objects `
      + `across the input union at ${failure.at}; every arm that declares the path must share one schema object, `
      + "because coercing a cell through one arm's copy is the drift ref data-intake-and-edit-data §7 #6 bans";
  }
  return `intake projection target ${targetFieldId} walks through ${failure.at}, which is not a strict object`;
}

function projectionFingerprint(targets: readonly IntakeTarget[]): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:intake-projection:v1\0${canonicalJsonStringify(targets.map((entry) => ({
      targetFieldId: entry.targetFieldId,
      canonicalFieldId: entry.canonicalFieldId,
      required: entry.required,
      schemaHash: entry.schemaHash,
    })))}`,
  ));
}

export function defineIntakeProjection(
  inputSchema: z.ZodType,
  bindings: Readonly<Record<string, CanonicalField>>,
): IntakeProjection {
  const entries = Object.entries(bindings);
  if (entries.length === 0) throw new Error("an intake projection must declare at least one target field");

  const targets: IntakeTarget[] = [];
  const seenTargets = new Set<string>();

  for (const [rawTargetId, field] of entries) {
    const targetFieldId = IntakeTargetFieldIdSchema.parse(rawTargetId);
    if (seenTargets.has(targetFieldId)) throw new Error(`intake projection binds ${targetFieldId} twice`);
    seenTargets.add(targetFieldId);

    if (!isFactoryDefinedCanonicalField(field)) {
      throw new Error(
        `intake projection target ${targetFieldId} must use a registry canonical field, not a hand-built one`,
      );
    }

    const resolved = resolveSchemaPath(inputSchema, targetFieldId.split("."));
    if (isSchemaPathFailure(resolved)) {
      throw new Error(intakeTargetPathRefusal(targetFieldId, resolved));
    }
    if (resolved.schema !== field.schema) {
      throw new Error(
        `intake projection target ${targetFieldId} must reuse the canonical ${field.id} schema object; `
          + "a structurally similar copy is exactly the drift ref data-intake-and-edit-data §7 #6 bans",
      );
    }

    targets.push(IntakeTargetSchema.parse({
      targetFieldId,
      canonicalFieldId: field.id,
      label: field.label,
      required: !resolved.omissible,
      schemaHash: deriveSchemaHash(field.schema, "input"),
    }));
  }

  targets.sort((left, right) => left.targetFieldId.localeCompare(right.targetFieldId));

  const fingerprint = projectionFingerprint(targets);
  const byId = new Map(targets.map((entry) => [entry.targetFieldId, entry]));
  const projection: IntakeProjection = {
    inputSchema,
    targets: Object.freeze(targets),
    fingerprint,
    target: (id) => byId.get(id),
  };
  Object.freeze(projection);
  return projection;
}

export function requiredTargetIds(projection: IntakeProjection): readonly IntakeTargetFieldId[] {
  return projection.targets.filter((entry) => entry.required).map((entry) => entry.targetFieldId);
}
