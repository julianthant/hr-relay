import type { InputRunSurface, TypedInputSurface } from "../../../models/workflow/ingress.js";
import { previewRunInput } from "./run-start-input-preview.js";
import { typedInputDefaults, typedInputText, typedControlAvailable, usDateText } from "./run-start-typed-draft.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonObject, type JsonValue } from "../../../rules/validation/canonical-json.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { RunStartWorkflow } from "./run-start.js";
import type { RerunSource } from "../../../models/run/rerun.js";

export function retainedRerunDryRun(snapshot: RerunValuesSnapshot | null): boolean | undefined {
  if (snapshot?.retainedSteps !== undefined || snapshot?.source.dryRun === true) return snapshot.source.dryRun;
  return undefined;
}

export function defaultRerunSteps(snapshot: RerunValuesSnapshot, workflow: RunStartWorkflow): string[] {
  if (snapshot.source.workflow !== workflow.workflowId) throw new Error(formatErrorCatalogFailure(
    createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" })).text);
  return workflow.steps.map(step => step.key);
}

export function rerunsInOneClick(snapshot: RerunValuesSnapshot): boolean {
  return snapshot.source.outcome === "done" && snapshot.failedMembers === undefined && !snapshot.spreadsheets?.length
    && [...snapshot.steps, ...(snapshot.children ?? []).flatMap(child => child.steps)].every(step => step.state !== "failed" && step.nodes.every(node => node.state !== "failed"));
}

type PartialSourceInput = Extract<RerunValuesSnapshot["sourceInput"], { state: "partial" }>;
type TypedDraft = Record<string, string | boolean>;

function partialRerunMode(surface: TypedInputSurface, input: PartialSourceInput): string | null {
  if (surface.submitsMode === false) return surface.modes[0]?.value ?? null;
  return surface.modes.find(mode => input.value[surface.modeField] === mode.value)?.value ?? null;
}

function copyPartialValues(surface: TypedInputSurface, input: PartialSourceInput, draft: TypedDraft): void {
  for (const control of surface.controls) {
    const value = input.value[control.field];
    const text = "kind" in control && typeof value === "string" ? usDateText(value) : value;
    if (typeof text === typeof draft[control.field] && (typeof text === "boolean" || typeof text === "string")) draft[control.field] = text;
  }
}

function resetUnavailableControls(surface: TypedInputSurface, mode: string, draft: TypedDraft): void {
  for (const control of surface.controls) {
    if (typedControlAvailable(surface, draft, control.field)) continue;
    const defaults = typedInputDefaults(surface, mode);
    if (defaults[control.field] === undefined) continue;
    draft[control.field] = !("kind" in control) && control.placement !== "hidden" ? false : defaults[control.field];
  }
}

export function partialRerunTypedInput(surface: TypedInputSurface, input: PartialSourceInput) {
  const mode = partialRerunMode(surface, input);
  const draft: TypedDraft = { ...typedInputDefaults(surface, mode) };
  if (mode === null) return { draft, text: "", input: JsonValueSchema.parse({}) };
  copyPartialValues(surface, input, draft);
  resetUnavailableControls(surface, mode, draft);
  const submitted = surface.submitsMode === false ? Object.fromEntries(Object.entries(draft).filter(([field]) => field !== surface.modeField)) : draft;
  const value = JsonValueSchema.parse({ ...input.value, ...submitted });
  return { draft, text: input.identityCopied ? typedInputText(surface, value) : "", input: value };
}

export interface RerunValueDraft { readonly text: string; readonly copied: boolean }
export function initialRerunValueDrafts(snapshot: RerunValuesSnapshot, workflow: RunStartWorkflow): Readonly<Record<number, RerunValueDraft>> {
  if (workflow.inputRun.state !== "present") return {};
  const inputFields = new Set(workflow.inputRun.surface.parser.rules.map(rule => rule.emit));
  return Object.fromEntries(snapshot.values.flatMap((candidate, index) => candidate.state === "available" && candidate.targetStepKey === undefined && inputFields.has(candidate.targetFieldPath)
    ? [[index, { text: candidateText(candidate.value), copied: true }]] : []));
}
export function candidateText(value: JsonValue): string {
  return typeof value === "string" ? value : canonicalJsonStringify(value);
}
function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function plainRerunInputText(surface: InputRunSurface, source: RerunValuesSnapshot["sourceInput"]): string {
  if (source.state === "unavailable" || source.state === "partial" && !source.identityCopied) return "";
  const input = source.value;
  if (!isJsonObject(input)) return "";
  for (const rule of surface.parser.rules) {
    const value = input[rule.emit];
    if (typeof value !== "string") continue;
    const preview = previewRunInput(surface, value);
    const submission = preview.submissions[0];
    if (preview.entries.length === 1 && preview.entries[0]?.sourceText === value
      && isJsonObject(submission) && submission[rule.emit] === value) return value;
  }
  return "";
}
export function readCandidateDraft(candidate: RerunValuesSnapshot["values"][number], text: string): JsonValue {
  if (candidate.state !== "available") throw new Error("RERUN_VALUE_UNAVAILABLE");
  if (typeof candidate.value === "string") return text;
  return JsonValueSchema.parse(JSON.parse(text));
}
export function setRerunField(target: Record<string, JsonValue>, path: string, value: JsonValue): void {
  const keys = path.split(".");
  for (const [index, key] of keys.entries()) {
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("RERUN_VALUE_PATH_INVALID");
    if (index === keys.length - 1) target[key] = structuredClone(value);
    else {
      if (!Object.hasOwn(target, key)) target[key] = {};
      const child = target[key];
      if (child === null || typeof child !== "object" || Array.isArray(child)) throw new Error("RERUN_VALUE_PATH_CONFLICT");
      target = child as Record<string, JsonValue>;
    }
  }
}
export function rerunSubmission(snapshot: RerunValuesSnapshot, base: JsonValue,
  drafts: Readonly<Record<number, RerunValueDraft>>): { submission: JsonValue; copiedFrom: NonNullable<RerunSource["copiedFrom"]> } {
  if (base === null || typeof base !== "object" || Array.isArray(base)) throw new Error("RERUN_INPUT_OBJECT_REQUIRED");
  const submission = structuredClone(base) as Record<string, JsonValue>;
  const copiedFrom: NonNullable<RerunSource["copiedFrom"]> = [];
  for (const [index, draft] of Object.entries(drafts)) {
    const candidate = snapshot.values[Number(index)];
    if (candidate?.state !== "available" || candidate.targetStepKey !== undefined) throw new Error("RERUN_VALUE_COORDINATE_INVALID");
    const value = readCandidateDraft(candidate, draft.text);
    setRerunField(submission, candidate.targetFieldPath, value);
    if (draft.copied && canonicalJsonStringify(value) === canonicalJsonStringify(candidate.value)) {
      copiedFrom.push({ nodeId: candidate.nodeId, fieldPath: candidate.fieldPath, targetFieldPath: candidate.targetFieldPath });
    }
  }
  return { submission, copiedFrom };
}

export function rerunTypedSourceInput(surface: TypedInputSurface | undefined, source: RerunValuesSnapshot["sourceInput"]): JsonValue | undefined {
  if (source.state === "unavailable") return undefined;
  if (source.state === "available") return source.value;
  if (surface === undefined || !source.identityCopied) return undefined;
  return partialRerunTypedInput(surface, source).input;
}
