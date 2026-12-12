import {
  stepOmissionFactsSchema,
  IsoDateFactSchema,
  type StepOmissionField,
  type StepOmissionForm,
  type StepOmissionInput,
} from "../../../models/workflow/step-omission.js";
import type { StepOmissionDraft, StepOmissionFactDraft } from "./run-start-omission-model.js";

export type StepOmissionFieldRead =
  | Readonly<{ state: "value"; value: StepOmissionFactValue }>
  | Readonly<{ state: "unreadable"; message: string }>;

export type StepOmissionFactValue = string | number | boolean | null | readonly string[];

export type StepOmissionFactsFold =
  | Readonly<{ state: "facts"; facts: Readonly<Record<string, StepOmissionFactValue>> }>
  | Readonly<{ state: "invalid"; errors: Readonly<Record<string, string>> }>;

type SchemaIssue = Readonly<{ path: readonly PropertyKey[]; message: string }>;

function asFactValue(field: string, value: unknown): StepOmissionFactValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return Object.freeze([...value]);
  throw new Error(`omission field "${field}" parsed to a value no declared kind produces`);
}

function unreadable(message: string): StepOmissionFieldRead {
  return { state: "unreadable", message };
}

function readIsoDate(draft: string): StepOmissionFieldRead {
  const typed = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(draft.trim());
  const iso = typed === null ? "" : `${typed[3]}-${typed[1]}-${typed[2]}`;
  return IsoDateFactSchema.safeParse(iso).success ? { state: "value", value: iso } : unreadable("Type a date as MM/DD/YYYY.");
}

function readInteger(draft: string): StepOmissionFieldRead {
  const typed = draft.trim();
  if (typed.length === 0) return unreadable("Type a whole number.");
  if (!/^-?\d+$/u.test(typed)) return unreadable("Type a whole number, digits only.");
  return { state: "value", value: Number(typed) };
}

function readText(field: StepOmissionField, draft: string): StepOmissionFieldRead {
  switch (field.kind) {
    case "iso-date":
      return readIsoDate(draft);
    case "integer":
      return readInteger(draft);
    case "text-list":
      return { state: "value", value: draft.split("\n").map((line) => line.trim()).filter((line) => line.length > 0) };
    default:
      return { state: "value", value: draft };
  }
}

export function readStepOmissionField(
  field: StepOmissionField,
  draft: StepOmissionFactDraft | undefined,
): StepOmissionFieldRead {
  if (draft === undefined) return unreadable("Type a value.");
  if (field.kind === "boolean") {
    if (typeof draft !== "boolean") return unreadable("This field is a yes/no answer.");
    return { state: "value", value: draft };
  }
  if (typeof draft !== "string") return unreadable("This field is typed, not a yes/no answer.");
  if (field.optional === true && draft.trim() === "") return { state: "value", value: null };
  return readText(field, draft);
}

function readDraftFields(form: StepOmissionForm, draft: StepOmissionDraft) {
  const errors: Record<string, string> = {};
  const candidate: Record<string, StepOmissionFactValue> = {};
  for (const field of form.fields) {
    const read = readStepOmissionField(field, draft[field.key]);
    if (read.state === "unreadable") errors[field.key] = read.message;
    else candidate[field.key] = read.value;
  }
  return { errors, candidate };
}

function addSchemaIssues(errors: Record<string, string>, issues: readonly SchemaIssue[]): void {
  for (const issue of issues) {
    const key = issue.path.map(String)[0];
    if (key === undefined || errors[key] !== undefined) continue;
    errors[key] = issue.message;
  }
}

export function foldStepOmissionFacts(form: StepOmissionForm, draft: StepOmissionDraft, input?: StepOmissionInput): StepOmissionFactsFold {
  const { errors, candidate } = readDraftFields(form, draft);
  const parsed = stepOmissionFactsSchema(form, input).safeParse(candidate);
  if (!parsed.success) addSchemaIssues(errors, parsed.error.issues);
  if (Object.keys(errors).length > 0) return { state: "invalid", errors: Object.freeze(errors) };
  if (!parsed.success) throw new Error("a step omission form refused without naming a field");
  const facts: Record<string, StepOmissionFactValue> = {};
  for (const [key, value] of Object.entries(parsed.data)) facts[key] = asFactValue(key, value);
  return { state: "facts", facts: Object.freeze(facts) };
}
