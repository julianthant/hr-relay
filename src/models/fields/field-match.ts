import { normalizeHeader } from "./header.js";
import { CANONICAL_FIELDS, type CanonicalFieldId } from "./registry.js";

const fieldsByHeader = new Map<string, CanonicalFieldId>();
for (const field of Object.values(CANONICAL_FIELDS)) {
  for (const header of [field.label, ...field.aliases]) {
    const normalized = normalizeHeader(header);
    if (!fieldsByHeader.has(normalized)) fieldsByHeader.set(normalized, field.id);
  }
}

export function matchCanonicalField(header: string): CanonicalFieldId | undefined {
  return fieldsByHeader.get(normalizeHeader(header));
}
