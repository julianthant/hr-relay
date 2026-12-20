import { z } from "zod";
import { PositiveIntSchema } from "../../rules/identity/ids.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { TimelineCategoryKeySchema } from "./presentation.js";
import { InputFieldNameSchema, SurfaceFieldSchema, TextTemplateSchema, type TextTemplateSegmentSchema, type SurfaceValueSchema } from "./ingress-template.js";
import { InputParserSpecSchema, type EntryPatternNameSchema, type EntryRuleSchema, type ParsedInputEntrySchema } from "./ingress-parser.js";

export type TextTemplateSegment = z.infer<typeof TextTemplateSegmentSchema>;
export type TextTemplate = z.infer<typeof TextTemplateSchema>;
export type SurfaceField = z.infer<typeof SurfaceFieldSchema>;
export type SurfaceValue = z.infer<typeof SurfaceValueSchema>;

export type EntryPatternName = z.infer<typeof EntryPatternNameSchema>;
export type EntryRule = z.infer<typeof EntryRuleSchema>;
export type ParsedInputEntry = z.infer<typeof ParsedInputEntrySchema>;

export {
  InputFieldNameSchema, TextTemplateSegmentSchema, TextTemplateSchema,
  SurfaceValueSchema, SurfaceFieldSchema,
  renderTextTemplate,
} from "./ingress-template.js";
export {
  ENTRY_PATTERNS, EntryPatternNameSchema, ENTRY_PATTERN_NOUNS, EntryRuleSchema,
  entryRuleFields, InputParserSpecSchema, type InputParserSpec, ParsedInputEntrySchema,
  splitEntries, parseInputRunText, toRawSubmission, inputRunValueNoun,
  inputRunSeparatorLabel, inputRunParserLabel,
} from "./ingress-parser.js";

export const UploadFieldSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    field: InputFieldNameSchema,
    label: z.string().min(1),
    required: z.boolean(),
    placeholder: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal("boolean"),
    field: InputFieldNameSchema,
    label: z.string().min(1),
    initial: z.boolean(),
    description: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal("select"),
    field: InputFieldNameSchema,
    label: z.string().min(1),
    required: z.boolean(),
    options: z.array(z.strictObject({
      value: z.string().min(1),
      label: z.string().min(1),
    })).min(1),
  }),
]);
export type UploadFieldSpec = z.infer<typeof UploadFieldSpecSchema>;

export const FileAcceptSpecSchema = z.strictObject({
  mediaType: z.enum(["application/pdf", "image/png", "image/jpeg", "text/csv"]),
  extensions: z.array(z.string().regex(/^\.[a-z0-9]+$/, "extension must be a lowercase dotted suffix")).min(1),
  maxBytes: PositiveIntSchema,
});
export type FileAcceptSpec = z.infer<typeof FileAcceptSpecSchema>;

export const InputRunExampleSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().min(1),
  text: z.string().min(1),
  note: z.string().min(1),
});
export type InputRunExample = z.infer<typeof InputRunExampleSchema>;

const TypedInputControlBase = {
  field: InputFieldNameSchema,
  label: z.string().min(1),
  modes: z.array(z.string().min(1)).min(1),
  requires: z.array(InputFieldNameSchema),
};
const TypedInputControlSchema = z.union([
  z.strictObject({ ...TypedInputControlBase, placement: z.enum(["input", "step", "hidden"]) }),
  z.strictObject({ ...TypedInputControlBase, kind: z.literal("date"), placement: z.literal("input"),
    required: z.boolean(), refusal: z.string().min(1) }),
]);
export type TypedInputControl = z.infer<typeof TypedInputControlSchema>;
export type TypedDateControl = Extract<TypedInputControl, { kind: "date" }>;

export { parseUsDateFact as parseTypedDate } from "./step-omission.js";
const TypedInputModeSchema = z.strictObject({
  value: z.string().min(1), label: z.string().min(1),
  inputLabel: z.string().min(1), placeholder: z.string().min(1),
  defaults: z.array(SurfaceFieldSchema),
  parser: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("entries"), spec: InputParserSpecSchema }),
    z.strictObject({ kind: z.literal("name-tuple"), delimiter: z.string().min(1),
      familyName: InputFieldNameSchema, givenName: InputFieldNameSchema,
      identifiers: z.array(z.strictObject({ field: InputFieldNameSchema, canonicalField: z.enum(["ssn", "text"]) })).min(1),
      missing: z.string().min(1), missingIdentifiersCode: z.literal("PERSON_LOOKUP_MATCH_INPUT_MISSING_IDENTIFIERS"),
      shapeRefusal: z.string().min(1).optional(), missingRefusal: z.string().min(1).optional(),
    }),
  ]),
  display: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("first-present"), fields: z.array(InputFieldNameSchema).min(1) }),
    z.strictObject({ kind: z.literal("tuple"), fields: z.array(InputFieldNameSchema).min(1), separator: z.string(), missing: z.string(), masked: z.array(InputFieldNameSchema) }),
  ]),
  identityFields: z.array(InputFieldNameSchema).min(1),
});
export const TypedInputSurfaceSchema = z.strictObject({
  modeField: InputFieldNameSchema, modeLabel: z.string().min(1), initialMode: z.string().min(1).nullable(),
  description: z.string().min(1),
  submitsMode: z.literal(false).optional(),
  modes: z.array(TypedInputModeSchema).min(1), controls: z.array(TypedInputControlSchema),
}).refine(surface => surface.submitsMode === undefined || surface.modes.length === 1,
  { message: "a surface that submits no mode must declare exactly one mode", path: ["submitsMode"] });
export type TypedInputSurface = z.infer<typeof TypedInputSurfaceSchema>;
export type TypedInputDraft = Readonly<Record<string, string | boolean>>;

export function splitPeopleBatch(text: string) {
  return text.split(/[,;\n]/u).map(entry => entry.trim()).filter(Boolean);
}

export const InputRunSurfaceSchema = z.strictObject({
  worksheetInput: z.literal("roster").optional(),
  peopleBatch: z.literal(true).optional(),
  placeholder: z.string().min(1),
  parser: InputParserSpecSchema,
  assistantOnly: z.literal(true).optional(),
  workbookRows: z.strictObject({
    typeId: z.string().min(1).refine(value => value.trim().length > 0), inputField: InputFieldNameSchema,
  }).optional(),
  typedInput: TypedInputSurfaceSchema.optional(),
  examples: z.array(InputRunExampleSchema).min(1).optional(),
  supportsDryRun: z.boolean().optional(),
  emptyOpensUpload: z.boolean().optional(),
}).refine(surface => surface.workbookRows === undefined
  || surface.parser.rules.some(rule => rule.emit === surface.workbookRows?.inputField),
{ message: "workbook row input field must be emitted by the input parser", path: ["workbookRows", "inputField"] });
export type InputRunSurface = z.infer<typeof InputRunSurfaceSchema>;

export const UploadRunSurfaceSchema = z.strictObject({
  pdfInput: z.union([
    z.strictObject({ documentsField: InputFieldNameSchema, asOfField: InputFieldNameSchema, reviewerField: InputFieldNameSchema }),
    z.strictObject({ documentField: InputFieldNameSchema, fileNameField: InputFieldNameSchema, readingIdField: InputFieldNameSchema, fixed: z.record(z.string(), JsonValueSchema) }),
  ]).optional(),
  ocrStep: TimelineCategoryKeySchema.optional(),
  title: TextTemplateSchema,
  fields: z.array(UploadFieldSpecSchema),
  accepts: z.array(FileAcceptSpecSchema).min(1),
  successMessage: TextTemplateSchema,
  supportsDryRun: z.boolean().optional(),
});
export type UploadRunSurface = z.infer<typeof UploadRunSurfaceSchema>;

export const WorkflowSurfacesSchema = z.strictObject({
  inputRun: InputRunSurfaceSchema.optional(),
  uploadRun: UploadRunSurfaceSchema.optional(),
});
export type WorkflowSurfaces = z.infer<typeof WorkflowSurfacesSchema>;
