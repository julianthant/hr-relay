import { z } from "zod";
import { describeNumber, describeString, refuse, UndescribableProof } from "./proof-constraints.js";

type ProofShapeLeaf =
  | { readonly kind: "structured"; readonly path: string }
  | { readonly kind: "fixed"; readonly path: string; readonly value: string | number | boolean }
  | {
    readonly kind: "text";
    readonly path: string;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: string;
    readonly format?: "iso-datetime";
    readonly serverOnlyRules: boolean;
  }
  | { readonly kind: "choice"; readonly path: string; readonly options: readonly string[] }
  | {
    readonly kind: "integer";
    readonly path: string;
    readonly minimum?: number;
    readonly maximum?: number;
  }
  | { readonly kind: "boolean"; readonly path: string };

export type ProofShapeField = ProofShapeLeaf & { readonly nullable?: true };

export type ProofShape =
  | { readonly state: "described"; readonly fields: readonly ProofShapeField[] }
  | { readonly state: "undescribable"; readonly reason: string };

function definitionOf(schema: z.core.$ZodType): { readonly [key: string]: unknown } {
  return schema._zod.def as z.core.$ZodTypeDef & { readonly [key: string]: unknown };
}

interface CheckDefinition {
  readonly [key: string]: unknown;
}

function checksOf(definition: { readonly [key: string]: unknown }): readonly CheckDefinition[] {
  const raw = definition.checks;
  if (!Array.isArray(raw)) return [];
  return raw.map((check) => definitionOf(check as z.core.$ZodType));
}

function describeLeaf(path: string, schema: z.core.$ZodType): ProofShapeField {
  const definition = definitionOf(schema);
  const type = String(definition.type);
  switch (type) {
    case "nullable": {
      const inner = definition.innerType;
      if (inner === null || typeof inner !== "object" || !("_zod" in inner) || checksOf(definition).length !== 0) {
        refuse(path, "has an unsupported nullable definition");
      }
      return { ...describeLeaf(path, inner as z.core.$ZodType), nullable: true };
    }
    case "string":
      return describeString(path, definition, checksOf(definition));
    case "number":
      return describeNumber(path, checksOf(definition));
    case "boolean":
      return { kind: "boolean", path };
    case "enum": return describeEnum(path, definition);
    case "literal": return describeLiteral(path, definition);
    default:
      refuse(path, `is a zod "${type}", which this describer does not model`);
  }
}

const structuredFields = new WeakSet<z.core.$ZodType>();

export function structuredProofField<T extends z.ZodObject | z.ZodArray>(schema: T): T;
export function structuredProofField(schema: unknown) {
  if (!(schema instanceof z.ZodObject || schema instanceof z.ZodArray)) {
    throw new TypeError("A structured proof field requires an object or array");
  }
  const marked = schema.clone();
  structuredFields.add(marked);
  return marked;
}

function checkStructured(path: string, schema: z.core.$ZodType, ancestors: Set<z.core.$ZodType>): void {
  if (ancestors.has(schema)) refuse(path, "contains a recursive schema");
  ancestors.add(schema);
  if (schema instanceof z.ZodArray) {
    checkStructured(path, schema.element, ancestors);
  } else if (schema instanceof z.ZodObject) {
    if (!(schema.def.catchall instanceof z.ZodNever)) refuse(path, "requires a strict object");
    const children = Object.entries<unknown>(schema.shape);
    if (children.length === 0) refuse(path, "contains an empty object");
    for (const [key, child] of children) {
      if (!(child instanceof z.ZodType)) refuse(path, "contains an unsupported schema");
      checkStructured(`${path}.${key}`, child, ancestors);
    }
  } else {
    if (schema instanceof z.ZodNullable) refuse(path, "contains a nullable observation");
    describeLeaf(path, schema);
  }
  ancestors.delete(schema);
}

function describeObject(path: string, schema: z.core.$ZodType, depth: number): ProofShapeField[] {
  const definition = definitionOf(schema);
  const type = String(definition.type);
  if (type !== "object") {
    refuse(path, `is a zod "${type}"; a proof this surface can compose is an object of named fields`);
  }
  const shape = definition.shape;
  if (shape === null || typeof shape !== "object") refuse(path, "is an object with no readable shape");
  const catchall = definition.catchall;
  if (catchall !== undefined && String(definitionOf(catchall as z.core.$ZodType).type) !== "never") {
    refuse(path, "admits unknown keys, so no field list can claim to be the whole proof");
  }
  const fields: ProofShapeField[] = [];
  for (const [key, member] of Object.entries(shape as Record<string, z.core.$ZodType>)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (structuredFields.has(member)) {
      if (!(catchall instanceof z.ZodNever)) refuse(path, "requires a strict proof object");
      checkStructured(childPath, member, new Set());
      fields.push({ kind: "structured", path: childPath });
      continue;
    }
    if (String(definitionOf(member).type) === "object") {
      if (depth === 0) {
        refuse(childPath, "nests deeper than this describer walks; a proof form addresses one dotted level");
      }
      fields.push(...describeObject(childPath, member, depth - 1));
      continue;
    }
    fields.push(describeLeaf(childPath, member));
  }
  return fields;
}

export function describeProofShape(schema: z.core.$ZodType): ProofShape {
  try {
    const fields = describeObject("", schema, 1);
    if (fields.length === 0) {
      return { state: "undescribable", reason: "the proof schema declares no fields at all" };
    }
    return { state: "described", fields };
  } catch (error) {
    if (error instanceof UndescribableProof) return { state: "undescribable", reason: error.message };
    throw error;
  }
}

function describeEnum(path: string, definition: CheckDefinition): ProofShapeField {
  const entries = definition.entries;
  if (entries === null || typeof entries !== "object") refuse(path, "is an enum with no readable options");
  const values: readonly unknown[] = Object.values(entries as Record<string, unknown>);
  const options = values.filter((option): option is string => typeof option === "string");
  if (options.length === 0 || options.length !== values.length) {
    refuse(path, "is an enum whose options are not all strings");
  }
  return { kind: "choice", path, options };
}

function describeLiteral(path: string, definition: CheckDefinition): ProofShapeField {
  const values = definition.values;
  if (!Array.isArray(values) || values.length !== 1) {
    refuse(path, "is a multi-valued literal; the schema pins no single value for it");
  }
  const [value] = values as readonly unknown[];
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    refuse(path, `pins the literal ${String(value)}, which is not a value a wire can carry`);
  }
  return { kind: "fixed", path, value };
}
