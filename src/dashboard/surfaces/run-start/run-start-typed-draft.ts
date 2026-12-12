import { parseTypedDate, type TypedDateControl, type TypedInputDraft, type TypedInputSurface } from "../../../models/workflow/ingress.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { validateNameTupleRecord } from "./run-start-name-tuple.js";

export type TypedMode = NonNullable<ReturnType<typeof typedInputMode>>;

const NO_MODE = "Typed input source has no mode";

function invalidField(field: string): Error {
  return new Error(`Typed input source field ${field} is invalid`);
}

export function typedInputMode(surface: TypedInputSurface, draft: TypedInputDraft) {
  const value = draft[surface.modeField] ?? surface.initialMode;
  if (value === null) return undefined;
  const mode = surface.modes.find(candidate => candidate.value === value);
  if (mode === undefined) throw new Error(`Undeclared input mode: ${String(value)}`);
  return mode;
}

export function typedDateControls(surface: TypedInputSurface, mode: string): readonly TypedDateControl[] {
  return surface.controls.filter((control): control is TypedDateControl => "kind" in control && control.modes.includes(mode));
}

function enteredText(draft: TypedInputDraft, field: string): string {
  const value = draft[field];
  return typeof value === "string" ? value.trim() : "";
}

export function typedDates(surface: TypedInputSurface, mode: string, draft: TypedInputDraft): Record<string, string> {
  return Object.fromEntries(typedDateControls(surface, mode).flatMap(control => {
    const text = enteredText(draft, control.field);
    if (text === "" ? control.required : parseTypedDate(text) === undefined) throw new Error(control.refusal);
    return text === "" ? [] : [[control.field, text]];
  }));
}

export function invalidDates(surface: TypedInputSurface, draft: TypedInputDraft, entered = false): Record<string, string> {
  const mode = typedInputMode(surface, draft);
  if (mode === undefined) return {};
  return Object.fromEntries(typedDateControls(surface, mode.value).flatMap(control => {
    const text = enteredText(draft, control.field);
    return (text === "" ? control.required && !entered : parseTypedDate(text) === undefined) ? [[control.field, control.refusal]] : [];
  }));
}

export function recordMode(surface: TypedInputSurface, record: Record<string, JsonValue>): string | undefined {
  if (surface.submitsMode === false) return surface.modes[0]?.value;
  const value = record[surface.modeField];
  return typeof value === "string" ? value : undefined;
}

export const usDateText = (value: string): string | undefined => {
  if (parseTypedDate(value) !== undefined) return value;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  return iso === null ? undefined : `${iso[2]}/${iso[3]}/${iso[1]}`;
};

function defaultValues(selected: TypedMode): [string, string | boolean][] {
  return selected.defaults.map(({ field, value }) => {
    if (value.kind === "count") throw new Error("Typed input controls require text or boolean defaults");
    return [field, value.kind === "text" ? value.text : value.value];
  });
}

export function typedInputDefaults(surface: TypedInputSurface, mode: string | null = surface.initialMode): TypedInputDraft {
  if (mode === null) return {};
  const selected = typedInputMode(surface, { [surface.modeField]: mode });
  if (selected === undefined) throw new Error(`Choose ${surface.modeLabel}.`);
  return { [surface.modeField]: mode, ...Object.fromEntries(typedDateControls(surface, mode).map(control => [control.field, ""])), ...Object.fromEntries(defaultValues(selected)) };
}

export function typedControlAvailable(surface: TypedInputSurface, draft: TypedInputDraft, field: string): boolean {
  const control = surface.controls.find(candidate => candidate.field === field);
  return control !== undefined && control.modes.includes(typedInputMode(surface, draft)?.value ?? "")
    && control.requires.every(required => draft[required] === true);
}

export function changeTypedInput(surface: TypedInputSurface, draft: TypedInputDraft, field: string, value: string | boolean): TypedInputDraft {
  const next = field === surface.modeField ? { ...typedInputDefaults(surface, String(value)),
    ...Object.fromEntries(surface.controls.filter(control => control.placement === "hidden" && draft[control.field] !== undefined).map(control => [control.field, draft[control.field]])) }
    : { ...draft, [field]: value };
  for (const control of surface.controls) {
    if (!("kind" in control) && control.placement !== "hidden" && !typedControlAvailable(surface, next, control.field)) next[control.field] = false;
  }
  return next;
}

export function typedRecord(input: JsonValue): Record<string, JsonValue> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Typed input must be an object");
  return Object.fromEntries(Object.entries(input));
}

function displayText(display: TypedMode["display"], record: Record<string, JsonValue>): string {
  if (display.kind === "first-present") {
    const value = display.fields.map(field => record[field]).find(value => value !== undefined);
    if (typeof value !== "string" || value.length === 0) throw new Error("Typed input source has no display identity");
    return value;
  }
  return display.fields.map(field => {
    const value = record[field];
    if (value === undefined) return display.missing;
    if (typeof value !== "string" || value.length === 0) throw invalidField(field);
    return display.masked.includes(field) ? "[masked]" : value;
  }).join(display.separator);
}

export function typedInputText(surface: TypedInputSurface, input: JsonValue): string {
  const record = typedRecord(input);
  const modeValue = recordMode(surface, record);
  if (modeValue === undefined) throw new Error(NO_MODE);
  const selected = typedInputMode(surface, { [surface.modeField]: modeValue });
  if (selected === undefined) throw new Error(NO_MODE);
  return displayText(selected.display, record);
}

function restoredValue(record: Record<string, JsonValue>, field: string, expected: unknown, isDate: boolean): JsonValue {
  const value = record[field];
  if (typeof value !== typeof expected) throw invalidField(field);
  const text = isDate && typeof value === "string" ? usDateText(value) : value;
  if (text === undefined) throw invalidField(field);
  return text;
}

function restoreFields(surface: TypedInputSurface, record: Record<string, JsonValue>, mode: string): TypedInputDraft {
  const draft = { ...typedInputDefaults(surface, mode) };
  const dateFields = new Set(typedDateControls(surface, mode).map(control => control.field));
  for (const field of Object.keys(draft)) {
    if (field === surface.modeField && surface.submitsMode === false) continue;
    const text = restoredValue(record, field, draft[field], dateFields.has(field));
    if (typeof text === "string" || typeof text === "boolean") draft[field] = text;
  }
  return draft;
}

export function restoreTypedInput(surface: TypedInputSurface, input: JsonValue): TypedInputDraft {
  const record = typedRecord(input);
  const mode = recordMode(surface, record);
  if (mode === undefined) throw new Error(NO_MODE);
  const draft = restoreFields(surface, record, mode);
  const selected = typedInputMode(surface, draft);
  if (selected === undefined) throw new Error(NO_MODE);
  if (selected.parser.kind === "name-tuple") validateNameTupleRecord(selected.parser, record);
  for (const control of surface.controls) {
    if (draft[control.field] === true && !typedControlAvailable(surface, draft, control.field)) throw new Error(`${control.label} requires its declared mode and options`);
  }
  typedInputText(surface, input);
  return draft;
}
