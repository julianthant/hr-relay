import type { ProofShapeField } from "./proof-shape.js";

interface CheckDefinition {
  readonly [key: string]: unknown;
}

function numericCheck(check: CheckDefinition, key: string): number | undefined {
  const value = check[key];
  return typeof value === "number" ? value : undefined;
}

export class UndescribableProof extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "UndescribableProof";
  }
}

export function refuse(path: string, why: string): never {
  throw new UndescribableProof(`${path === "" ? "the proof root" : `proof field "${path}"`} ${why}`);
}

function regexSource(path: string, check: CheckDefinition): string {
  if (check.format !== "regex") {
    refuse(path, `carries the string format "${String(check.format)}", which this describer does not model`);
  }
  const source = check.pattern;
  if (!(source instanceof RegExp)) refuse(path, "carries a regex check with no readable pattern");
  return source.source;
}

export function describeString(path: string, definition: CheckDefinition, checks: readonly CheckDefinition[]): ProofShapeField {
  const isInstant = definition.format === "datetime";
  let minLength: number | undefined;
  let maxLength: number | undefined;
  let pattern: string | undefined;
  let serverOnlyRules = definition.format === "email";
  for (const check of checks) {
    switch (check.check) {
      case "min_length":
        minLength = numericCheck(check, "minimum");
        break;
      case "max_length":
        maxLength = numericCheck(check, "maximum");
        break;
      case "length_equals":
        minLength = numericCheck(check, "length");
        maxLength = numericCheck(check, "length");
        break;
      case "string_format": {
        if (check.format === "email") { serverOnlyRules = true; break; }
        pattern = regexSource(path, check);
        break;
      }
      case "custom":
        serverOnlyRules = true;
        break;
      default:
        refuse(path, `carries the string check "${String(check.check)}", which this describer does not model`);
    }
  }
  pattern = textPattern(isInstant, pattern, definition);
  return {
    kind: "text",
    path,
    ...(minLength === undefined ? {} : { minLength }),
    ...(maxLength === undefined ? {} : { maxLength }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(isInstant ? { format: "iso-datetime" as const } : {}),
    serverOnlyRules,
  };
}

export function describeNumber(path: string, checks: readonly CheckDefinition[]): ProofShapeField {
  let integer = false;
  let minimum: number | undefined;
  let maximum: number | undefined;
  for (const check of checks) {
    switch (check.check) {
      case "number_format":
        if (check.format !== "safeint" && check.format !== "int32" && check.format !== "uint32") {
          refuse(path, `carries the number format "${String(check.format)}", which this describer does not model`);
        }
        integer = true;
        break;
      case "greater_than": {
        const value = numericCheck(check, "value");
        if (value === undefined) refuse(path, "carries a lower bound with no readable value");
        minimum = check.inclusive === true ? value : value + 1;
        break;
      }
      case "less_than": {
        const value = numericCheck(check, "value");
        if (value === undefined) refuse(path, "carries an upper bound with no readable value");
        maximum = check.inclusive === true ? value : value - 1;
        break;
      }
      default:
        refuse(path, `carries the number check "${String(check.check)}", which this describer does not model`);
    }
  }
  if (!integer) {
    refuse(path, "is a non-integer number; a proof leaf a person types must have an exact spelling");
  }
  return {
    kind: "integer",
    path,
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
  };
}

function textPattern(instant: boolean, pattern: string | undefined, definition: CheckDefinition): string | undefined {
  if (!instant || pattern !== undefined) return pattern;
  const declared = definition.pattern;
  return declared instanceof RegExp ? declared.source : undefined;
}
