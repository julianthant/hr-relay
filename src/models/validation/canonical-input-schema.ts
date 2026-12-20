import { z } from "zod";
import { auditContractBoundarySchema } from "./contract-boundary.js";

function schemaDefinition(schema: z.core.$ZodType): { readonly [key: string]: unknown } {
  return schema._zod.def as z.core.$ZodTypeDef & { readonly [key: string]: unknown };
}

const INGRESS_NODE_REASONS: Readonly<Record<string, string>> = {
  default: "re-applies a default, so a deploy could rewrite an in-flight run's input",
  prefault: "re-applies a fallback, so a deploy could rewrite an in-flight run's input",
  catch: "swallows invalid stored bytes instead of failing loud",
  transform: "re-transforms an already-transformed snapshot",
  pipe: "chains ingress parsing into a validation-only schema",
  success: "converts a parse failure into a boolean instead of failing loud",
};

export function auditCanonicalInputSchema(
  schema: z.core.$ZodType,
  label: string,
): readonly string[] {
  const issues: string[] = [...auditContractBoundarySchema(schema, label)];
  const seen = new Set<z.core.$ZodType>();
  function visit(current: z.core.$ZodType, path: string): void {
    if (seen.has(current)) return;
    seen.add(current);
    const definition = schemaDefinition(current);
    const type = String(definition.type);
    const banned = INGRESS_NODE_REASONS[type];
    if (banned !== undefined) {
      issues.push(`${path} uses ${type}, which ${banned}`);
      return;
    }
    if (definition.coerce === true) {
      issues.push(`${path} coerces, so a stored value of the wrong type would be silently accepted`);
      return;
    }
    if (current._zod.def.checks?.some(check => check._zod.def.check === "overwrite")) {
      issues.push(`${path} uses overwrite, which can rewrite a stored value`);
    }
    visitChildren(definition, type, path, visit);
  }
  visit(schema, label);
  return issues;
}

function visitChildren(
  definition: ReturnType<typeof schemaDefinition>,
  type: string,
  path: string,
  visit: (child: z.core.$ZodType, path: string) => void,
): void {
  if (type === "object") {
    for (const [key, child] of Object.entries(definition.shape as Readonly<Record<string, z.core.$ZodType>>)) {
      visit(child, `${path}.${key}`);
    }
    return;
  }
  if (type === "union") {
    for (const [index, option] of (definition.options as z.core.$ZodType[]).entries()) {
      visit(option, `${path}|${String(index)}`);
    }
    return;
  }
  if (type === "array") {
    visit(definition.element as z.core.$ZodType, `${path}[]`);
    return;
  }
  if (type === "lazy") {
    visit((definition.getter as () => z.core.$ZodType)(), `${path}<lazy>`);
    return;
  }
  if (type === "intersection") {
    visit(definition.left as z.core.$ZodType, `${path}&left`);
    visit(definition.right as z.core.$ZodType, `${path}&right`);
    return;
  }
  if (type === "tuple") {
    for (const [index, item] of (definition.items as z.core.$ZodType[]).entries()) {
      visit(item, `${path}[${String(index)}]`);
    }
    if (definition.rest !== null && definition.rest !== undefined) {
      visit(definition.rest as z.core.$ZodType, `${path}[...]`);
    }
    return;
  }
  if (["optional", "nullable", "readonly", "nonoptional"].includes(type)) {
    visit(definition.innerType as z.core.$ZodType, `${path}?`);
  }
}
