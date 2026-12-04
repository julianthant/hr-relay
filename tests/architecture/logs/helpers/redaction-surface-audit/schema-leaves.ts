import { z } from "zod";
import { ObservedDataPointWireSchema } from "../../../../../src/models/events/types.js";
import { RedactedContactValueSchema } from "../../../../../src/models/processing/normalization/normalize-contact.js";
import { RedactedFieldSchema, RedactedValueSchema } from "../../../../../src/rules/redaction/redaction.js";

export const SurfaceLeafKindSchema = z.enum([
  /** An enum, a literal, a number, a boolean, or a pattern/format-constrained string. */
  "closed",
  /** A `RedactedField`/`RedactedValue` subtree — it carries its own declaration. */
  "declared-redacted",
  /** An unconstrained string. */
  "free-text",
  /** Open JSON, an empty object, or an open record. */
  "open-json",
]);
export type SurfaceLeafKind = z.infer<typeof SurfaceLeafKindSchema>;

export interface SurfaceLeaf {
  readonly path: string;
  readonly kind: SurfaceLeafKind;
}

type JsonSchemaNode = Readonly<Record<string, unknown>>;

function asNode(value: unknown): JsonSchemaNode | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonSchemaNode)
    : undefined;
}

// Capture declaration identity before JSON conversion erases it.
const DECLARED_REDACTION_SCHEMAS = new Set<z.core.$ZodType>([
  RedactedFieldSchema, RedactedValueSchema,
  ObservedDataPointWireSchema.shape.values.element, RedactedContactValueSchema,
]);
const DECLARED_REDACTION = "x-relay-audit-declared-redaction";

function collectLeaves(node: unknown, path: string, out: SurfaceLeaf[]): void {
  const schema = asNode(node);
  if (schema === undefined) {
    out.push({ path, kind: "open-json" });
    return;
  }
  if (schema[DECLARED_REDACTION] === true) {
    out.push({ path, kind: "declared-redacted" });
    return;
  }
  if (Array.isArray(schema.enum) || Object.hasOwn(schema, "const")) {
    out.push({ path, kind: "closed" });
    return;
  }
  if (collectUnionLeaves(schema, path, out)) return;

  // Recursive JSON stays open because following its references would not terminate.
  if (schema.$ref !== undefined) {
    out.push({ path, kind: "open-json" });
    return;
  }
  if (Array.isArray(schema.type) && schema.type.length > 0) {
    const types: readonly unknown[] = schema.type;
    for (const type of types) collectLeaves({ ...schema, type }, path, out);
    return;
  }
  if (schema.type === "object" || schema.properties !== undefined) {
    collectObjectLeaves(schema, path, out);
    return;
  }
  if (schema.type === "array") {
    collectLeaves(schema.items, `${path}[]`, out);
    return;
  }
  out.push({ path, kind: scalarLeafKind(schema) });
}

function collectUnionLeaves(schema: JsonSchemaNode, path: string, out: SurfaceLeaf[]): boolean {
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const arms = schema[key];
    if (Array.isArray(arms)) {
      for (const arm of arms) collectLeaves(arm, path, out);
      return true;
    }
  }
  return false;
}

function collectObjectLeaves(schema: JsonSchemaNode, path: string, out: SurfaceLeaf[]): void {
  const properties = asNode(schema.properties) ?? {};
  const keys = Object.keys(properties).sort();
  if (keys.length === 0) {
    out.push({ path, kind: "open-json" });
    return;
  }
  for (const key of keys) {
    collectLeaves(properties[key], path === "" ? key : `${path}.${key}`, out);
  }
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    out.push({ path: `${path}.*`, kind: "open-json" });
  }
}

function scalarLeafKind(schema: JsonSchemaNode): SurfaceLeafKind {
  if (schema.type === "string") {
    const constrained = typeof schema.pattern === "string" || typeof schema.format === "string";
    return constrained ? "closed" : "free-text";
  }
  if (
    schema.type === "number" || schema.type === "integer"
    || schema.type === "boolean" || schema.type === "null"
  ) return "closed";
  // A leaf the walk cannot classify still needs review.
  return "open-json";
}

const LEAF_KIND_SEVERITY: Readonly<Record<SurfaceLeafKind, number>> = Object.freeze({
  closed: 0,
  "declared-redacted": 0,
  "free-text": 1,
  "open-json": 2,
});

export function surfaceLeaves(schema: z.ZodType): readonly SurfaceLeaf[] {
  const json = z.toJSONSchema(schema, {
    io: "output", unrepresentable: "any", cycles: "ref",
    override({ zodSchema, jsonSchema }) {
      if (DECLARED_REDACTION_SCHEMAS.has(zodSchema)) jsonSchema[DECLARED_REDACTION] = true;
      else if (Object.hasOwn(z.globalRegistry.get(zodSchema) ?? {}, DECLARED_REDACTION)) delete jsonSchema[DECLARED_REDACTION];
    },
  });
  const collected: SurfaceLeaf[] = [];
  collectLeaves(json, "", collected);
  const strongest = new Map<string, SurfaceLeaf>();
  for (const leaf of collected) {
    const previous = strongest.get(leaf.path);
    if (previous === undefined || LEAF_KIND_SEVERITY[leaf.kind] > LEAF_KIND_SEVERITY[previous.kind]) {
      strongest.set(leaf.path, leaf);
    }
  }
  return Object.freeze([...strongest.values()].sort((left, right) => left.path.localeCompare(right.path)));
}

/** The leaves that need a declared origin — the rest carry their own proof. */
export function decidableLeaves(schema: z.ZodType): readonly SurfaceLeaf[] {
  return surfaceLeaves(schema).filter(({ kind }) => kind === "free-text" || kind === "open-json");
}
