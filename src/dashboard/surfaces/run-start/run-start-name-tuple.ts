import { CANONICAL_FIELDS } from "../../../models/fields/registry.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { TypedInputSurface } from "../../../models/workflow/ingress.js";
import { JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";

export type NameTupleParser = Extract<TypedInputSurface["modes"][number]["parser"], { kind: "name-tuple" }>;
type NameTupleIdentifier = NameTupleParser["identifiers"][number];

function missingIdentifiersText(parser: NameTupleParser): string {
  return formatErrorCatalogFailure(createErrorCatalogFailure(parser.missingIdentifiersCode, {})).text;
}

function splitTupleEntries(text: string, delimiter: string): string[] {
  return text.split(delimiter).flatMap(part => part.split("\n"));
}

export function tupleEntries(text: string, delimiter: string): string[] {
  return splitTupleEntries(text, delimiter).map(entry => entry.trim()).filter(Boolean);
}

function checkIdentifier(parser: NameTupleParser, identifier: NameTupleIdentifier, record: Record<string, JsonValue>): void {
  const value = record[identifier.field];
  if (value === undefined) return;
  if (identifier.canonicalField === "ssn") CANONICAL_FIELDS.ssn.schema.parse(value);
  else if (typeof value !== "string" || value.trim().length === 0 || value.toLowerCase() === parser.missing.toLowerCase()) throw new Error(`Typed input source field ${identifier.field} is invalid`);
}

export function validateNameTupleRecord(parser: NameTupleParser, record: Record<string, JsonValue>): void {
  for (const field of [parser.familyName, parser.givenName]) {
    const value = record[field];
    CANONICAL_FIELDS.fullName.schema.parse(typeof value === "string" ? value.trim() : undefined);
  }
  if (!parser.identifiers.some(identifier => record[identifier.field] !== undefined)) throw new Error(missingIdentifiersText(parser));
  for (const identifier of parser.identifiers) checkIdentifier(parser, identifier, record);
}

function legalNameParts(legalName: string): { family: string | undefined; given: string } {
  const parts = legalName.split(",").map(part => part.trim());
  return {
    family: parts.length > 1 ? parts[0] : legalName.split(/\s+/u).at(-1),
    given: parts.length > 1 ? parts.slice(1).join(", ").trim() : legalName.split(/\s+/u).slice(0, -1).join(" "),
  };
}

function tupleIdentifierValues(parser: NameTupleParser, identifiers: readonly string[]): Record<string, string> {
  return Object.fromEntries(parser.identifiers.flatMap((identifier, index) => {
    const value = identifiers[index];
    if (!value || value.toLowerCase() === parser.missing.toLowerCase()) return [];
    return [[identifier.field, identifier.canonicalField === "ssn" ? CANONICAL_FIELDS.ssn.schema.parse(value.replaceAll("-", "")) : value]];
  }));
}

export function parseNameTupleEntry(parser: NameTupleParser, entry: string, named: Readonly<Record<string, unknown>>, options: Readonly<Record<string, unknown>>): JsonValue {
  const fields = entry.split(",").map(field => field.trim());
  if (fields.length < parser.identifiers.length + 1 || fields.some(field => field === "")) throw new Error(parser.shapeRefusal ?? missingIdentifiersText(parser));
  const identifiers = fields.splice(-parser.identifiers.length);
  const { family, given } = legalNameParts(fields.join(", "));
  const values = tupleIdentifierValues(parser, identifiers);
  if (Object.keys(values).length === 0) throw new Error(parser.missingRefusal ?? missingIdentifiersText(parser));
  return JsonValueSchema.parse({ ...named,
    [parser.familyName]: CANONICAL_FIELDS.fullName.schema.parse(family), [parser.givenName]: CANONICAL_FIELDS.fullName.schema.parse(given), ...values, ...options });
}

export function maskedTupleRow(parser: NameTupleParser, entry: string): string {
  const fields = entry.split(",").map(field => field.trim());
  return fields.length > parser.identifiers.length && fields.at(-1)?.toLowerCase() !== parser.missing.toLowerCase() && fields.at(-1) !== ""
    ? [...fields.slice(0, -1), "[masked]"].join(", ") : fields.join(", ");
}
