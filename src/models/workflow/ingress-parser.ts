import type { EntryPatternName, EntryRule, ParsedInputEntry, SurfaceValue } from "./ingress.js";
import { z } from "zod";
import { collapseWhitespace } from "../fields/cell-coercion.js";
import { InputFieldNameSchema, SurfaceFieldSchema } from "./ingress-template.js";

export const ENTRY_PATTERNS = Object.freeze({
  eid: /^10\d{6}$/,
  "ucpath-transaction": /^(10\d{6})[ \t]+(T\d{6,})$/u,
  "ucpath-emergency-contacts": /^(10\d{6})[ \t]+emergency-contacts$/iu,
  digits: /^\d+$/,
  "document-number": /^\d{3,8}$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "non-empty": /\S/,
});
export const EntryPatternNameSchema = z.enum(["eid", "ucpath-transaction", "ucpath-emergency-contacts", "digits", "document-number", "email", "non-empty"]);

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

export const ENTRY_PATTERN_NOUNS: Readonly<
  Record<EntryPatternName, Readonly<{ one: string; many: string; shape: string }>>
> = ENTRY_PATTERN_PROSE;

function listPhrase(items: readonly string[]): string {
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

export const EntryRuleSchema = z.strictObject({
  when: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pattern"), pattern: EntryPatternNameSchema }),
    z.strictObject({ kind: z.literal("otherwise") }),
  ]),
  emit: InputFieldNameSchema,
  secondCapture: InputFieldNameSchema.optional(),
  constants: z.array(SurfaceFieldSchema).optional(),
}).refine(rule => (rule.when.kind === "pattern" && rule.when.pattern === "ucpath-transaction")
  ? rule.secondCapture !== undefined && rule.secondCapture !== rule.emit
  : rule.secondCapture === undefined, {
  message: "Only the UCPath transaction pattern requires a second output field.",
  path: ["secondCapture"],
});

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
  rules: z.array(EntryRuleSchema).min(1),
  constants: z.array(SurfaceFieldSchema).optional(),
  unmatched: z.string().min(1).optional(),
});
export type InputParserSpec = z.infer<typeof InputParserSpecSchema>;

export const ParsedInputEntrySchema = z.strictObject({
  index: z.number().int().nonnegative(),
  sourceText: z.string().min(1),
  fields: z.array(SurfaceFieldSchema).min(1),
});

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

export function inputRunValueNoun(spec: InputParserSpec): string {
  const nouns = [...new Set(spec.rules.flatMap((rule) =>
    rule.when.kind === "pattern" ? [ENTRY_PATTERN_PROSE[rule.when.pattern].many] : []))];
  return nouns.length === 0 ? "entries" : listPhrase(nouns);
}

export function inputRunSeparatorLabel(spec: InputParserSpec): string {
  if (spec.split.kind === "whole-text") return "the whole box is one entry";
  const shown = spec.split.delimiters.map((delimiter) => (delimiter === "\n" ? "a new line" : `“${delimiter}”`));
  return `separated by ${listPhrase(shown)}`;
}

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

export function splitPeopleBatch(text: string) {
  return text.split(/[,;\n]/u).map(entry => entry.trim()).filter(Boolean);
}
