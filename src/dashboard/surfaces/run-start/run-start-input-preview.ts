import { z } from "zod";
import { ENTRY_PATTERNS, ENTRY_PATTERN_NOUNS, inputRunValueNoun, parseInputRunText, splitEntries, toRawSubmission,
  type InputParserSpec, type InputRunSurface, type TypedInputDraft, type TypedInputSurface } from "../../../models/workflow/ingress.js";
import { JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { maskedTupleRow, parseNameTupleEntry, tupleEntries } from "./run-start-name-tuple.js";
import { invalidDates, recordMode, requireMode, restoreTypedInput, typedControlAvailable, typedDates, typedInputDefaults, typedInputText, typedRecord, type TypedMode } from "./run-start-typed-draft.js";

export interface RunInputPreview {
  readonly entries: readonly Readonly<{ index: number; sourceText: string }>[];
  readonly submissions: readonly JsonValue[];
  readonly problem: string | null;
  readonly refusedIndexes?: readonly number[];
  readonly rowProblems?: readonly Readonly<{ sheetId: string; rowId: string; text: string }>[];
  readonly dateProblems?: Readonly<Record<string, string>>;
}

function searchRows(parser: InputParserSpec, text: string) {
  const { split, rules } = parser;
  if (split.kind !== "delimited" || !rules.some(rule => rule.emit === "name")) return undefined;
  const rows = split.delimiters.reduce((parts, delimiter) => parts.flatMap(row => row.split(delimiter)), [text]);
  return rows.map(row => row.trim().replace(/,\s+/gu, ", ")).filter(Boolean);
}

function searchParts(row: string, index: number) {
  const parts = row.split(/[,\t]/u).map(part => part.trim());
  if (parts.every(value => ENTRY_PATTERNS.eid.test(value) || ENTRY_PATTERNS.email.test(value))) return parts;
  if (/^\p{L}[\p{L}\p{M} .'’‐-]*(?:, *\p{L}[\p{L}\p{M} .'’‐-]*(?:, *(?:Jr\.?|Sr\.?|II|III|IV))?)?$/iu.test(row)) return [row];
  throw new Error(`Check row ${index + 1} and separate people with a new line`);
}

function parseEntries(parser: InputParserSpec, text: string) {
  const rows = searchRows(parser, text);
  if (!rows || parser.split.kind !== "delimited") return parseInputRunText(parser, text);
  return parseInputRunText(parser, rows.flatMap(searchParts).join(parser.split.delimiters[0]));
}

function typedPeople({ surface, mode, text, draft, sourceInput }: {
  surface: TypedInputSurface; mode: TypedMode; text: string; draft: TypedInputDraft; sourceInput: JsonValue | undefined;
}): readonly JsonValue[] {
  if (sourceInput !== undefined) restoreTypedInput(surface, sourceInput);
  const options = { ...Object.fromEntries(mode.defaults.map(({ field }) => [field, draft[field]])), ...typedDates(surface, mode.value, draft) };
  if (sourceInput !== undefined) {
    const source = typedRecord(sourceInput);
    if (recordMode(surface, source) === mode.value && text === typedInputText(surface, source)) return [JsonValueSchema.parse({ ...source, ...options })];
  }
  for (const control of surface.controls) {
    if (options[control.field] === true && !typedControlAvailable(surface, draft, control.field)) throw new Error(`${control.label} requires its declared mode and options`);
  }
  const named = surface.submitsMode === false ? {} : { [surface.modeField]: mode.value };
  const parser = mode.parser;
  if (parser.kind === "entries") return parseEntries(parser.spec, text).map(entry => JsonValueSchema.parse({ ...toRawSubmission(entry), ...named, ...options }));
  return tupleEntries(text, parser.delimiter).map(entry => parseNameTupleEntry(parser, entry, named, options));
}

function uniquePeople(mode: TypedMode, people: readonly JsonValue[]): JsonValue[] {
  const unique = new Map<string, JsonValue>();
  for (const person of people) {
    const record = typedRecord(person);
    const key = JSON.stringify(mode.identityFields.map(field => record[field] ?? null)).toLowerCase().replace(/\s+/gu, " ");
    if (!unique.has(key)) unique.set(key, person);
  }
  return [...unique.values()];
}

function previewTyped(declaration: TypedInputSurface, text: string, draft: TypedInputDraft, sourceInput: JsonValue | undefined): RunInputPreview {
  const mode = requireMode(declaration, draft);
  const values = { ...typedInputDefaults(declaration, mode.value), ...draft };
  const submissions = uniquePeople(mode, typedPeople({ surface: declaration, mode, text, draft: values, sourceInput }));
  return { entries: submissions.map((person, index) => ({ index, sourceText: typedInputText(declaration, person) })), submissions, problem: null };
}

function previewPlain(parser: InputParserSpec, text: string): RunInputPreview {
  const parsed = parseEntries(parser, text);
  const keys = parsed.map(entry => JSON.stringify(toRawSubmission(entry)));
  const entries = parsed.filter((_, index) => keys.indexOf(keys[index] ?? "") === index).map((entry, index) => ({ ...entry, index }));
  return { entries, submissions: entries.map(entry => JsonValueSchema.parse(toRawSubmission(entry))), problem: null };
}

function emptyPreview(surface: InputRunSurface, draft: TypedInputDraft): RunInputPreview {
  const dateProblems = surface.typedInput === undefined ? {} : invalidDates(surface.typedInput, draft, true);
  return { entries: [], submissions: [], problem: null, ...(Object.keys(dateProblems).length === 0 ? {} : { dateProblems }) };
}

function plainRefusal(caught: unknown): string {
  if (caught instanceof z.ZodError) return caught.issues[0]?.message ?? "This entry is not valid.";
  return caught instanceof Error ? caught.message : String(caught);
}

function refusedInput(surface: InputRunSurface, text: string, draft: TypedInputDraft) {
  const typed = surface.typedInput;
  const chosen = typed === undefined ? undefined : draft[typed.modeField] ?? typed.initialMode;
  const parser = typed?.modes.find(candidate => candidate.value === chosen)?.parser;
  const entryParser = typed === undefined ? surface.parser : parser?.kind === "entries" ? parser.spec : undefined;
  const texts = parser?.kind === "name-tuple"
    ? tupleEntries(text, parser.delimiter).map(entry => maskedTupleRow(parser, entry))
    : searchRows(entryParser ?? surface.parser, text) ?? splitEntries(entryParser ?? surface.parser, text);
  return { entryParser, rows: texts.map((sourceText, index) => ({ index, sourceText })) };
}

function failedRowIndexes(parser: InputParserSpec, rows: RunInputPreview["entries"]): number[] {
  return rows.flatMap(row => {
    try {
      parseEntries(parser, row.sourceText);
      return [];
    } catch {
      return [row.index];
    }
  });
}

function identifierFormat(parser: InputParserSpec): string | undefined {
  const [rule] = parser.rules;
  if (parser.rules.length !== 1 || rule?.when.kind !== "pattern") return undefined;
  const { pattern } = rule.when;
  if (pattern !== "eid" && pattern !== "document-number") return undefined;
  const { one, shape } = ENTRY_PATTERN_NOUNS[pattern];
  return `Enter ${one} (${shape}).`;
}

function refusedPreview(surface: InputRunSurface, text: string, draft: TypedInputDraft, caught: unknown): RunInputPreview {
  const { entryParser, rows } = refusedInput(surface, text, draft);
  const dateProblems = surface.typedInput === undefined ? {} : invalidDates(surface.typedInput, draft);
  const refused = { entries: rows, submissions: [], problem: plainRefusal(caught) };
  if (Object.keys(dateProblems).length > 0) return { ...refused, refusedIndexes: [], dateProblems };
  if (entryParser === undefined) return refused;
  const refusedIndexes = failedRowIndexes(entryParser, rows);
  const format = refusedIndexes.length > 0 || rows.length === 0 ? identifierFormat(entryParser) : undefined;
  return {
    ...refused,
    problem: format ?? refused.problem,
    ...(refusedIndexes.length === 0 ? {} : { refusedIndexes }),
  };
}

export function previewRunInput(surface: InputRunSurface, text: string, draft: TypedInputDraft = {}, sourceInput?: JsonValue): RunInputPreview {
  if (text.trim().length === 0) return emptyPreview(surface, draft);
  try {
    if (surface.typedInput !== undefined) return previewTyped(surface.typedInput, text, draft, sourceInput);
    return previewPlain(surface.parser, text);
  } catch (caught) {
    return refusedPreview(surface, text, draft, caught);
  }
}

export function inputRunFieldLabel(parser: InputParserSpec): string {
  const noun = inputRunValueNoun(parser);
  return noun === "Kuali document numbers" ? "Kuali ID" : noun.charAt(0).toUpperCase() + noun.slice(1);
}
