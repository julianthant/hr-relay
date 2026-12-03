/** Run-surface ingress: closed, serializable domain unions with exhaustive interpreters, so one declaration drives both the server's start command and the client's panel. */
import { z } from "zod";
import { DateOnlySchema, PositiveIntSchema } from "../../rules/identity/ids.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { UsDateFactSchema } from "./step-omission.js";
import { TimelineCategoryKeySchema } from "./presentation.js";
import { collapseWhitespace } from "../fields/cell-coercion.js";

/** A field name as it appears in a workflow input schema. */
export const InputFieldNameSchema = z.string().regex(
  /^[a-z][A-Za-z0-9]*$/,
  "input field name must be a camelCase identifier",
);

/* ── text templates ──────────────────────────────────────────────────────── */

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

/* ── the typed values both interpreters exchange ─────────────────────────── */

/** Closed values cannot carry undeclared runtime options. */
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

/** Render a template against resolved fields. A missing field throws — it never renders blank. */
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

/* ── typed-text ingress ──────────────────────────────────────────────────── */

/** Closed patterns prevent operator input from reaching arbitrary regex execution. */
export const ENTRY_PATTERNS = Object.freeze({
  eid: /^10\d{6}$/,
  "ucpath-transaction": /^(10\d{6})[ \t]+(T\d{6,})$/u,
  "ucpath-emergency-contacts": /^(10\d{6})[ \t]+emergency-contacts$/iu,
  digits: /^\d+$/,
    /* A Kuali Build document number — `KualiDocumentNumberSchema`'s own three-to-eight-digit rule, pinned equal by a guard so the box cannot accept a shape the workflow refuses. */
  "document-number": /^\d{3,8}$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "non-empty": /\S/,
});
export const EntryPatternNameSchema = z.enum(["eid", "ucpath-transaction", "ucpath-emergency-contacts", "digits", "document-number", "email", "non-empty"]);
export type EntryPatternName = z.infer<typeof EntryPatternNameSchema>;

/** The operator's words for each pattern, declared beside the regex so words and rule move together and a guard pins the two key sets equal. */
const ENTRY_PATTERN_PROSE = Object.freeze({
  eid: { one: "an employee ID", many: "employee IDs", shape: "eight digits beginning 10" },
  "ucpath-transaction": { one: "a UCPath transaction lookup", many: "UCPath transaction lookups",
    shape: "an employee ID followed by a space and a transaction number beginning with T" },
  "ucpath-emergency-contacts": { one: "a UCPath emergency contact lookup", many: "UCPath emergency contact lookups",
    shape: "an employee ID followed by a space and emergency-contacts" },
  digits: { one: "a number", many: "numbers", shape: "digits only" },
  "document-number": {
    one: "a Kuali document number",
    many: "Kuali document numbers",
    shape: "three to eight digits, the number printed at the top of the separation request",
  },
  email: { one: "an email address", many: "email addresses", shape: "text either side of one @, with a dot after it" },
  "non-empty": { one: "a value", many: "values", shape: "any text that is not blank" },
} satisfies Readonly<Record<EntryPatternName, Readonly<{ one: string; many: string; shape: string }>>>);

/** The pattern legend, exposed so a guard can pin it against `ENTRY_PATTERNS`. */
export const ENTRY_PATTERN_NOUNS: Readonly<
  Record<EntryPatternName, Readonly<{ one: string; many: string; shape: string }>>
> = ENTRY_PATTERN_PROSE;

/** "a", "a or b", "a, b or c" — the one list-joining rule this module's prose uses. */
function listPhrase(items: readonly string[]): string {
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

export const EntryRuleSchema = z.strictObject({
  when: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pattern"), pattern: EntryPatternNameSchema }),
    z.strictObject({ kind: z.literal("otherwise") }),
  ]),
  /** The input field this entry's text becomes. */
  emit: InputFieldNameSchema,
  /** One named pattern supplies two captures instead of emitting the whole text. */
  secondCapture: InputFieldNameSchema.optional(),
  constants: z.array(SurfaceFieldSchema).optional(),
}).refine(rule => (rule.when.kind === "pattern" && rule.when.pattern === "ucpath-transaction")
  ? rule.secondCapture !== undefined && rule.secondCapture !== rule.emit
  : rule.secondCapture === undefined, {
  message: "Only the UCPath transaction pattern requires a second output field.",
  path: ["secondCapture"],
});
export type EntryRule = z.infer<typeof EntryRuleSchema>;

export function entryRuleFields(rule: EntryRule): readonly string[] {
  return rule.secondCapture === undefined ? [rule.emit] : [rule.emit, rule.secondCapture];
}

export const InputParserSpecSchema = z.strictObject({
  split: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("delimited"),
      delimiters: z.array(z.string().min(1)).min(1),
    }),
    z.strictObject({ kind: z.literal("whole-text") }),
  ]),
  /** First matching rule wins; an entry matching none is a loud parse failure. */
  rules: z.array(EntryRuleSchema).min(1),
  /** Fields the panel contributes to every entry (operator flags, never text). */
  constants: z.array(SurfaceFieldSchema).optional(),
  /** The sentence shown for an entry no rule claims. */
  unmatched: z.string().min(1).optional(),
});
export type InputParserSpec = z.infer<typeof InputParserSpecSchema>;

export const ParsedInputEntrySchema = z.strictObject({
  index: z.number().int().nonnegative(),
  sourceText: z.string().min(1),
  fields: z.array(SurfaceFieldSchema).min(1),
});
export type ParsedInputEntry = z.infer<typeof ParsedInputEntrySchema>;

export function splitEntries(spec: InputParserSpec, text: string): readonly string[] {
  if (spec.split.kind === "whole-text") {
    const whole = text.trim();
    return whole.length === 0 ? [] : [whole];
  }
  let parts: readonly string[] = [text];
  for (const delimiter of spec.split.delimiters) {
    parts = parts.flatMap((part) => part.split(delimiter));
  }
  return parts.map(collapseWhitespace).filter((part) => part.length > 0);
}

function matchRule(spec: InputParserSpec, entry: string): EntryRule | undefined {
  return spec.rules.find((rule) => rule.when.kind === "otherwise"
    || ENTRY_PATTERNS[rule.when.pattern].test(entry));
}

/** Interpret operator-typed text into one entry per intended run; fails loud on empty text and on an entry no rule claims. */
export function parseInputRunText(
  spec: InputParserSpec,
  text: string,
): readonly ParsedInputEntry[] {
  const entries = splitEntries(spec, text);
  if (entries.length === 0) {
    throw new Error("input-run text contained no entries to run");
  }
  return Object.freeze(entries.map((sourceText, index) => {
    const rule = matchRule(spec, sourceText);
    if (rule === undefined) {
      throw new Error(spec.unmatched ?? `input-run entry ${String(index)} ("${sourceText}") matched no parser rule`);
    }
    const values = new Map<string, SurfaceValue>();
    const match = rule.when.kind === "pattern" ? ENTRY_PATTERNS[rule.when.pattern].exec(sourceText) : null;
    const [, first, second] = match ?? [];
    values.set(rule.emit, { kind: "text", text: first ?? sourceText });
    if (rule.secondCapture !== undefined) {
      if (first === undefined || second === undefined) throw new Error("UCPath transaction lookup is missing an employee ID or a transaction number.");
      values.set(rule.secondCapture, { kind: "text", text: second });
    }
    const captured = new Set(values.keys());
    for (const constant of [...spec.constants ?? [], ...rule.constants ?? []]) {
      if (!captured.has(constant.field)) values.set(constant.field, constant.value);
    }
    const fields = Array.from(values, ([field, value]) => ({ field, value }));
    return ParsedInputEntrySchema.parse({ index, sourceText, fields });
  }));
}

/** Assemble one entry into a raw submission. The CALLER parses it with `descriptor.input`. */
export function toRawSubmission(entry: ParsedInputEntry): Record<string, string | boolean | number> {
  const submission: { [key: string]: string | boolean | number } = {};
  for (const { field, value } of entry.fields) {
    switch (value.kind) {
      case "text": submission[field] = value.text; break;
      case "boolean": submission[field] = value.value; break;
      case "count": submission[field] = value.value; break;
    }
  }
  return submission;
}

/* ── the parser, described to the operator ────────────────────────── */

/** What this box accepts, as a plural noun phrase, derived rather than authored. */
export function inputRunValueNoun(spec: InputParserSpec): string {
  const nouns = [...new Set(spec.rules.flatMap((rule) =>
    rule.when.kind === "pattern" ? [ENTRY_PATTERN_PROSE[rule.when.pattern].many] : []))];
  return nouns.length === 0 ? "entries" : listPhrase(nouns);
}

/** How the box is split, in words — the other half of the Field's label. */
export function inputRunSeparatorLabel(spec: InputParserSpec): string {
  if (spec.split.kind === "whole-text") return "the whole box is one entry";
  const shown = spec.split.delimiters.map((delimiter) => (delimiter === "\n" ? "a new line" : `“${delimiter}”`));
  return `separated by ${listPhrase(shown)}`;
}

/** The rules, stated — including whether an entry matching none refuses the whole box. */
export function inputRunParserLabel(spec: InputParserSpec): string {
  const shapes = [...new Set(spec.rules.flatMap((rule) => rule.when.kind === "pattern"
    ? [`${ENTRY_PATTERN_PROSE[rule.when.pattern].one} is ${ENTRY_PATTERN_PROSE[rule.when.pattern].shape}`]
    : []))];
  const fallback = spec.rules.some((rule) => rule.when.kind === "otherwise")
    ? "anything else is taken exactly as typed"
    : "an entry matching none of these refuses the whole box, and nothing is started";
  const sentence = [...shapes, fallback].join("; ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/* ── upload ingress ──────────────────────────────────────────────────────── */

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

export const UploadedFileSchema = z.strictObject({
  fileName: z.string().min(1),
  mediaType: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
});
export type UploadedFile = z.infer<typeof UploadedFileSchema>;

/** Interpret submitted upload-panel values; unknown fields, missing required values and out-of-vocabulary selects all throw. */
export function resolveUploadFields(
  specs: readonly UploadFieldSpec[],
  submitted: readonly SurfaceField[],
): readonly SurfaceField[] {
  const declared = new Set(specs.map((spec) => spec.field));
  for (const value of submitted) {
    if (!declared.has(value.field)) {
      throw new Error(`upload surface received undeclared field "${value.field}"`);
    }
  }
  if (new Set(submitted.map((value) => value.field)).size !== submitted.length) {
    throw new Error("upload surface received the same field twice");
  }
  return Object.freeze(specs.map((spec) => {
    const supplied = submitted.find((value) => value.field === spec.field);
    switch (spec.kind) {
      case "boolean": {
        if (supplied === undefined) {
          return SurfaceFieldSchema.parse({ field: spec.field, value: { kind: "boolean", value: spec.initial } });
        }
        if (supplied.value.kind !== "boolean") {
          throw new Error(`upload field "${spec.field}" expects a boolean, received ${supplied.value.kind}`);
        }
        return supplied;
      }
      case "text": {
        if (supplied === undefined || supplied.value.kind !== "text" || supplied.value.text.trim().length === 0) {
          if (spec.required) throw new Error(`upload field "${spec.field}" is required`);
          return SurfaceFieldSchema.parse({ field: spec.field, value: { kind: "text", text: "" } });
        }
        return supplied;
      }
      case "select": {
        if (supplied === undefined || supplied.value.kind !== "text") {
          if (spec.required) throw new Error(`upload field "${spec.field}" is required`);
          return SurfaceFieldSchema.parse({ field: spec.field, value: { kind: "text", text: "" } });
        }
        const chosen = supplied.value.text;
        if (!spec.options.some((option) => option.value === chosen)) {
          throw new Error(`upload field "${spec.field}" received out-of-vocabulary value "${chosen}"`);
        }
        return supplied;
      }
    }
  }));
}

/** A file the accept list does not cover is refused, never coerced to a default type. */
export function assertFileAccepted(accepts: readonly FileAcceptSpec[], file: UploadedFile): void {
  const suffix = file.fileName.toLowerCase().slice(file.fileName.lastIndexOf("."));
  const match = accepts.find((accept) => accept.mediaType === file.mediaType
    && accept.extensions.includes(suffix));
  if (match === undefined) {
    throw new Error(`upload "${file.fileName}" (${file.mediaType}) is not an accepted file for this surface`);
  }
  if (file.byteLength > match.maxBytes) {
    throw new Error(
      `upload "${file.fileName}" is ${String(file.byteLength)} bytes, over the ${String(match.maxBytes)}-byte limit`,
    );
  }
}

/* ── the descriptor's `surfaces` container ───────────────────────────────── */

/** One example the run modal offers as a button that types for the operator, carrying the exact `text` the box receives. */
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
/** A boolean switch carries no kind; a date is one value the operator types as MM/DD/YYYY for the whole start, which the start plan refuses with `refusal` and stores as an ISO date. */
const TypedInputControlSchema = z.union([
  z.strictObject({ ...TypedInputControlBase, placement: z.enum(["input", "step", "hidden"]) }),
  z.strictObject({ ...TypedInputControlBase, kind: z.literal("date"), placement: z.literal("input"),
    required: z.boolean(), refusal: z.string().min(1) }),
]);
export type TypedInputControl = z.infer<typeof TypedInputControlSchema>;
export type TypedDateControl = Extract<TypedInputControl, { kind: "date" }>;

/** The operator's MM/DD/YYYY as an ISO date, or undefined when it is not one real calendar date. */
export function parseTypedDate(text: string): string | undefined {
  if (!UsDateFactSchema.safeParse(text).success) return undefined;
  const [month, day, year] = text.split("/");
  return DateOnlySchema.safeParse(`${year}-${month}-${day}`).data;
}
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
      /** The sentences shown for an entry with too few parts and for one whose identifiers are all missing. */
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
  /* `false` keeps the mode out of every submission, for a workflow whose input has one way to name a subject and no mode field. */
  submitsMode: z.literal(false).optional(),
  modes: z.array(TypedInputModeSchema).min(1), controls: z.array(TypedInputControlSchema),
}).refine(surface => surface.submitsMode === undefined || surface.modes.length === 1,
  { message: "a surface that submits no mode must declare exactly one mode", path: ["submitsMode"] });
export type TypedInputSurface = z.infer<typeof TypedInputSurfaceSchema>;
export type TypedInputDraft = Readonly<Record<string, string | boolean>>;

export const InputRunSurfaceSchema = z.strictObject({
  placeholder: z.string().min(1),
  parser: InputParserSpecSchema,
  assistantOnly: z.literal(true).optional(),
  workbookRows: z.strictObject({
    typeId: z.string().min(1).refine(value => value.trim().length > 0), inputField: InputFieldNameSchema,
  }).optional(),
  typedInput: TypedInputSurfaceSchema.optional(),
    /* Declared, and proved typeable by `defineWorkflowDescriptor`: every example's text must parse under this surface's own parser and satisfy the workflow's input schema. */
  examples: z.array(InputRunExampleSchema).min(1).optional(),
    /* DERIVED, never authored: stamped from the graph's `dryRun: "stop-after-prepare"` transaction nodes, because previewability is a property of what a workflow writes. */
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
    /* DERIVED, never authored: stamped from the graph's preview boundary nodes, as on the input-run surface, and served on the bootstrap wire from the descriptor's dry-run support. */
  supportsDryRun: z.boolean().optional(),
});
export type UploadRunSurface = z.infer<typeof UploadRunSurfaceSchema>;

export const WorkflowSurfacesSchema = z.strictObject({
  inputRun: InputRunSurfaceSchema.optional(),
  uploadRun: UploadRunSurfaceSchema.optional(),
});
export type WorkflowSurfaces = z.infer<typeof WorkflowSurfacesSchema>;
