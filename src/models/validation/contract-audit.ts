import type { z } from "zod";

type Definition = z.core.$ZodTypes["_zod"]["def"];
type ReadDefinition = (schema: z.core.$ZodType) => Definition;

export function auditSchema(schema: z.core.$ZodType, label: string, read: ReadDefinition): readonly string[] {
  const issues: string[] = [];
  const seen = new Set<z.core.$ZodType>();
  const rootType = read(schema).type;
  if (rootType !== "object" && rootType !== "union") {
    issues.push(`${label} must be a strict object or strict-object union`);
  }
  function visit(current: z.core.$ZodType, path: string): void {
    if (seen.has(current)) return;
    seen.add(current);
    const definition = read(current);
    const { type } = definition;
    if (type === "any" || type === "unknown") {
      issues.push(`${path} cannot contain z.${type}`);
    } else if (type === "record" || type === "map" || type === "set") {
      issues.push(`${path} cannot contain decision-bearing ${type} values`);
    } else if (type === "object") {
      if (definition.catchall?._zod.def.type !== "never") issues.push(`${path} must use z.strictObject`);
      for (const [key, child] of Object.entries(definition.shape)) visit(child, `${path}.${key}`);
    } else {
      visitChildren(definition, path, visit);
    }
  }
  visit(schema, label);
  return issues;
}

function visitChildren(definition: Definition, path: string, visit: (schema: z.core.$ZodType, path: string) => void): void {
  const { type } = definition;
  if (type === "union") {
    for (const [index, option] of definition.options.entries()) visit(option, `${path}|${String(index)}`);
  } else if (type === "array") {
    visit(definition.element, `${path}[]`);
  } else if (type === "lazy") {
    visit(definition.getter(), `${path}<lazy>`);
  } else if ("innerType" in definition && ["optional", "nullable", "default", "readonly", "nonoptional", "catch"].includes(type)) {
    visit(definition.innerType, `${path}?`);
  } else if (type === "pipe") {
    visit(definition.in, `${path}<in>`);
    visit(definition.out, `${path}<out>`);
  } else if (type === "intersection") {
    visit(definition.left, `${path}&left`);
    visit(definition.right, `${path}&right`);
  } else if (type === "tuple") {
    for (const [index, item] of definition.items.entries()) visit(item, `${path}[${String(index)}]`);
    if (definition.rest !== null && definition.rest !== undefined) visit(definition.rest, `${path}[...]`);
  }
}
