import { z } from "zod";

export const InputFieldNameSchema = z.string().regex(
  /^[a-z][A-Za-z0-9]*$/,
  "input field name must be a camelCase identifier",
);

export const TextTemplateSegmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("literal"), text: z.string().min(1) }),
  z.strictObject({ kind: z.literal("field"), field: InputFieldNameSchema }),
  z.strictObject({
    kind: z.literal("count"),
    field: InputFieldNameSchema,
    singular: z.string().min(1),
    plural: z.string().min(1),
  }),
]);
export type TextTemplateSegment = z.infer<typeof TextTemplateSegmentSchema>;

export const TextTemplateSchema = z.strictObject({
  segments: z.array(TextTemplateSegmentSchema).min(1),
});
export type TextTemplate = z.infer<typeof TextTemplateSchema>;

export const SurfaceValueSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({ kind: z.literal("boolean"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("count"), value: z.number().int().nonnegative() }),
]);
export type SurfaceValue = z.infer<typeof SurfaceValueSchema>;

export const SurfaceFieldSchema = z.strictObject({
  field: InputFieldNameSchema,
  value: SurfaceValueSchema,
});
export type SurfaceField = z.infer<typeof SurfaceFieldSchema>;

function surfaceValueText(value: SurfaceValue): string {
  switch (value.kind) {
    case "text": return value.text;
    case "boolean": return value.value ? "yes" : "no";
    case "count": return String(value.value);
  }
}

function findField(fields: readonly SurfaceField[], field: string, owner: string): SurfaceField {
  const found = fields.find((candidate) => candidate.field === field);
  if (found === undefined) {
    throw new Error(`${owner} references field "${field}", which the surface did not supply`);
  }
  return found;
}

export function renderTextTemplate(
  template: TextTemplate,
  fields: readonly SurfaceField[],
  owner = "text template",
): string {
  return template.segments.map((segment) => {
    switch (segment.kind) {
      case "literal":
        return segment.text;
      case "field":
        return surfaceValueText(findField(fields, segment.field, owner).value);
      case "count": {
        const value = findField(fields, segment.field, owner).value;
        if (value.kind !== "count") {
          throw new Error(`${owner} count segment "${segment.field}" received a ${value.kind} value`);
        }
        return `${String(value.value)} ${value.value === 1 ? segment.singular : segment.plural}`;
      }
    }
  }).join("");
}
