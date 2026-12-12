import { z } from "zod";
import { auditSchema } from "./contract-audit.js";
import { boundaryLeaves, collectionLeaves, leavesForModes } from "./contract-leaves.js";

function schemaDefinition(schema: z.core.$ZodType) {
  return schema._zod.def as z.core.$ZodTypes["_zod"]["def"];
}

export function auditContractBoundarySchema(schema: z.core.$ZodType, label: string): readonly string[] {
  return auditSchema(schema, label, schemaDefinition);
}

export function assertContractBoundarySchema(schema: z.core.$ZodType, label: string): void {
  const issues = auditContractBoundarySchema(schema, label);
  if (issues.length > 0) throw new Error(issues.join("; "));
}

function schemaOwnsPath(
  schema: z.core.$ZodType,
  parts: readonly string[],
  unionRule: "every" | "some" = "every",
  collections = false,
): boolean {
  const ancestry = new WeakMap<object, Set<string>>();
  function visit(current: z.core.$ZodType, remaining: readonly string[]): boolean {
    if (remaining.length === 0) return true;
    const signature = remaining.join(".");
    const currentObject = current;
    const signatures = ancestry.get(currentObject) ?? new Set<string>();
    if (signatures.has(signature)) return false;
    signatures.add(signature);
    ancestry.set(currentObject, signatures);
    try {
      return owns(current, remaining);
    } finally {
      signatures.delete(signature);
    }
  }
  function owns(current: z.core.$ZodType, remaining: readonly string[]): boolean {
    const definition = schemaDefinition(current);
    const { type } = definition;
    if (type === "object") {
      const [head, ...tail] = remaining;
      if (head === undefined) return true;
      const shape = definition.shape;
      return Object.hasOwn(shape, head) && visit(shape[head], tail);
    }
    if (type === "array" && collections) return visit(definition.element, remaining);
    if (type === "union") return definition.options[unionRule]((option) => visit(option, remaining));
    if (type === "lazy") return visit(definition.getter(), remaining);
    if ("innerType" in definition && ["optional", "nullable", "default", "readonly", "nonoptional", "catch"].includes(type)) {
      return visit(definition.innerType, remaining);
    }
    if (type === "pipe") return visit(definition.out, remaining);
    if (type === "intersection") {
      return visit(definition.left, remaining)
        || visit(definition.right, remaining);
    }
    return false;
  }
  return visit(schema, parts);
}

export function assertSchemaOwnsPath(schema: z.core.$ZodType, path: string, owner: string): void {
  if (!schemaOwnsPath(schema, path.split("."))) throw new Error(`${owner} references unknown schema field ${path}`);
}

export function assertSchemaOffersPath(schema: z.core.$ZodType, path: string, owner: string): void {
  if (!schemaOwnsPath(schema, path.split("."), "some")) {
    throw new Error(`${owner} references unknown schema field ${path}`);
  }
}

export function assertSchemaOffersCollectionPath(schema: z.core.$ZodType, path: string, owner: string): void {
  if (!schemaOwnsPath(schema, path.split("."), "some", true)) throw new Error(`${owner} references unknown schema field ${path}`);
}

function booleanValue(definition: ReturnType<typeof schemaDefinition>): boolean {
  return definition.type === "boolean" || (definition.type === "literal"
    && definition.values.length > 0 && definition.values.every(value => typeof value === "boolean"));
}

export function assertBooleanSelectionField(schema: z.core.$ZodType, field: string, owner: string): void {
  const seen = new Set<z.core.$ZodType>();
  function visit(current: z.core.$ZodType, atField: boolean): boolean | undefined {
    if (seen.has(current)) return false;
    seen.add(current);
    try {
      const definition = schemaDefinition(current);
      const { type } = definition;
      if (type === "union") {
        const offered = definition.options.map(option => visit(option, atField))
          .filter(value => value !== undefined);
        return offered.length === 0 ? undefined : offered.every(Boolean);
      }
      if (type === "lazy") return visit(definition.getter(), atField);
      if ("innerType" in definition && ["optional", "default", "readonly", "nonoptional", "catch"].includes(type)) {
        return visit(definition.innerType, atField);
      }
      if (!atField && type === "object") {
        const shape = definition.shape;
        return Object.hasOwn(shape, field) ? visit(shape[field], true) : undefined;
      }
      return atField && booleanValue(definition);
    } finally { seen.delete(current); }
  }
  if (visit(schema, false) !== true) throw new Error(`${owner} selection field must be boolean`);
}

export function sealDeclarativeMetadata<Value>(
  value: Value,
  seen = new WeakMap<object, unknown>(),
): Value {
  if (typeof value === "function" || value instanceof z.ZodType) return value;
  if (value === null || typeof value !== "object") return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached as Value;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(sealDeclarativeMetadata(item, seen));
    return Object.freeze(copy) as Value;
  }
  const prototype = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("task contract declarative metadata must use plain canonical objects");
  }
  const copy: { [key: string]: unknown } = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = sealDeclarativeMetadata(item, seen);
  return Object.freeze(copy) as Value;
}

export const ContractSchemaLeafKindSchema = z.enum([
  "string", "number", "boolean", "bigint", "date", "enum", "literal",
  "null", "list", "value",
]);
export type ContractSchemaLeafKind = z.infer<typeof ContractSchemaLeafKindSchema>;

export interface ContractSchemaLeaf {
  readonly path: string;
  readonly kind: ContractSchemaLeafKind;
  readonly presence: "always" | "sometimes";
  readonly options?: readonly string[];
}

export function contractSchemaLeaves(schema: z.core.$ZodType): readonly ContractSchemaLeaf[] {
  return boundaryLeaves(schema, "declared", schemaDefinition);
}

export function contractSchemaLeavesForModes(schema: z.core.$ZodType, modeField: string, modes: readonly string[]): readonly ContractSchemaLeaf[] {
  return leavesForModes(schema, modeField, modes, schemaDefinition);
}

export function contractCollectionFieldLeaves(schema: z.core.$ZodType): readonly ContractSchemaLeaf[] {
  return collectionLeaves(schema, schemaDefinition);
}

export function contractCollectionFieldOptions(schema: z.core.$ZodType, path: string, owner: string): readonly string[] | undefined {
  assertSchemaOffersCollectionPath(schema, path, owner);
  return contractCollectionFieldLeaves(schema).find(leaf => leaf.path === path)?.options;
}
