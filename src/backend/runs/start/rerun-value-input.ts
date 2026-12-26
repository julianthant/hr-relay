import { publishesCrmArchives } from "../../../rules/crm-doc-download/documents.js";
import { CrmDownloadedPeopleSchema } from "../../../models/systems/crm/documents.js";
import type { z } from "zod";
import { workflowDelegatedDescriptor, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { RerunValueMappingsSchema } from "../../../models/workflow/rerun-values.js";
import { rerunInputFieldAccepts, rerunTargetAccepts } from "../../../models/validation/rerun-values.js";
import { workbookInputBinding } from "../workbooks.js";
import { refuse, type ValueSource } from "./rerun-value-source.js";
import type { NodeFact } from "./rerun-value-steps.js";

function atPath(value: JsonValue, path: string): JsonValue | undefined {
  let current = value;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)
      || (Array.isArray(current) && !/^(?:0|[1-9][0-9]*)$/u.test(key))) return undefined;
    const next: unknown = Reflect.get(current, key);
    if (next === undefined) return undefined;
    current = JsonValueSchema.parse(next);
  }
  return current;
}

export function containsProtected(value: JsonValue, privateValues: readonly string[]): boolean {
  if (typeof value === "string") return privateValues.some((secret) => value.includes(secret));
  if (value === null || typeof value !== "object") return false;
  return Object.values(value).some((child) => containsProtected(JsonValueSchema.parse(child), privateValues));
}

function acceptsExactly(schema: z.ZodType, value: JsonValue): boolean {
  const parsed = schema.safeParse(value);
  return parsed.success && canonicalJsonStringify(parsed.data) === canonicalJsonStringify(value);
}

export function readProtection(source: ValueSource) {
  const { run } = source;
  const bindings = retainedRunProtectedBindings(run);
  const privateValues = bindings.map(({ inputPath }) => {
    const value = atPath(run.input.parsed.value, inputPath);
    if (typeof value !== "string" || value.length === 0) refuse("source-invalid");
    return value;
  });
  return { ...source, bindings, privateValues };
}

export type ProtectedSource = ReturnType<typeof readProtection>;

export function mappedValues({ descriptor, checkpoints, bindings, privateValues }: ProtectedSource, facts: ReadonlyMap<string, NodeFact>) {
  const mappings = RerunValueMappingsSchema.parse(descriptor.rerunValues ?? []);
  const values: RerunValuesSnapshot["values"] = mappings.map((mapping) => {
    const step = descriptor.timeline.find((category) => category.nodes.some(({ id }) => id === mapping.nodeId));
    if (step === undefined) refuse("source-invalid");
    const coordinates = { ...mapping, sourceStepKey: step.key };
    const checkpoint = checkpoints.get(mapping.nodeId);
    if (facts.get(mapping.nodeId)?.state !== "completed" || checkpoint === undefined)
      return { ...coordinates, state: "unavailable", reason: "not-completed" };
    const value = atPath(checkpoint.output.value, mapping.fieldPath);
    if (value === undefined) return { ...coordinates, state: "unavailable", reason: "not-recorded" };
    const safe = atPath(valueFreeProtectedData(checkpoint.output.value, bindings), mapping.fieldPath);
    if (safe === undefined || canonicalJsonStringify(safe) !== canonicalJsonStringify(value) || containsProtected(value, privateValues))
      return { ...coordinates, state: "unavailable", reason: "protected" };
    if (!rerunTargetAccepts(descriptor, mapping, value)
      || !rerunTargetAccepts({ input: descriptor.canonicalInput, stepOmissions: descriptor.stepOmissions }, mapping, value)) return { ...coordinates, state: "unavailable", reason: "target-invalid" };
    const provenance = [...checkpoint.provenance].filter(({ path }) => path === mapping.fieldPath || mapping.fieldPath.startsWith(`${path}.`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (provenance === undefined) return { ...coordinates, state: "unavailable", reason: "provenance-unavailable" };
    return { ...coordinates, state: "available", value, provenance,
      checkpoint: { attempt: checkpoint.attempt, writtenAt: checkpoint.writtenAt,
        ...(checkpoint.claimGeneration === undefined ? {} : { claimGeneration: checkpoint.claimGeneration }) } };
  });
  return values;
}

export function typedOmissions({ run, descriptor, privateValues }: ProtectedSource) {
  const typed = (run.envelope.stepOmissions ?? []).filter((entry) => {
    if (entry.workflow !== undefined && !descriptor.startRows.some(({ target }) => target?.workflow === entry.workflow && target?.step === entry.step)) return false;
    const owner = entry.workflow === undefined ? descriptor : workflowDelegatedDescriptor(descriptor, entry.workflow);
    const spec = owner.stepOmissions.find(({ step }) => step === entry.step);
    return spec !== undefined
      && !spec.form.fields.some(field => field.withheld === true && Object.hasOwn(entry.facts, field.key) && entry.facts[field.key] !== null)
      && !containsProtected(JsonValueSchema.parse(entry.facts), privateValues);
  });
  return typed;
}

type SourceInput = RerunValuesSnapshot["sourceInput"];
type TypedInput = NonNullable<NonNullable<AnyWorkflowDescriptor["surfaces"]["inputRun"]>["typedInput"]>;

function partialInput(descriptor: AnyWorkflowDescriptor, input: JsonValue, declaration: TypedInput): SourceInput {
  const mode = declaration.modes.find(mode => atPath(input, declaration.modeField) === mode.value);
  const accepted: Record<string, JsonValue> = {};
  if (mode !== undefined) for (const field of [declaration.modeField, ...mode.defaults.map(entry => entry.field), ...mode.identityFields]) {
    const value = atPath(input, field);
    if (value !== undefined && rerunInputFieldAccepts(descriptor.input, field, value)
      && rerunInputFieldAccepts(descriptor.canonicalInput, field, value)) accepted[field] = value;
  }
  const copied = () => {
    const identityCopied = mode !== undefined && mode.identityFields.every(field => atPath(input, field) === undefined || Object.hasOwn(accepted, field))
      && (mode.parser.kind === "name-tuple" ? Object.hasOwn(accepted, mode.parser.familyName) && Object.hasOwn(accepted, mode.parser.givenName)
        && mode.parser.identifiers.some(identifier => Object.hasOwn(accepted, identifier.field))
        : mode.identityFields.some(field => Object.hasOwn(accepted, field)));
    return identityCopied;
  };
  const identityCopied = copied();
  if (!identityCopied) for (const field of mode?.identityFields ?? []) delete accepted[field];
  return { state: "partial", value: accepted, identityCopied };
}

function initialInput({ descriptor, run, bindings, older, privateValues }: ProtectedSource): SourceInput {
  let sourceInput: RerunValuesSnapshot["sourceInput"] = { state: "available", value: run.input.parsed.value };
  if (descriptor.stepOmissions.some(spec => spec.withholdsBoundInput?.(run.input.parsed.value) === true)
    || canonicalJsonStringify(valueFreeProtectedData(run.input.parsed.value, bindings)) !== canonicalJsonStringify(run.input.parsed.value)
    || containsProtected(run.input.parsed.value, privateValues)) sourceInput = { state: "unavailable", reason: "protected" };
  else if (older && descriptor.surfaces.inputRun?.typedInput !== undefined) {
    const input = run.input.parsed.value;
    const parsed = descriptor.input.safeParse(input);
    const canonical = descriptor.canonicalInput.safeParse(input);
    if (!parsed.success || !canonical.success || canonicalJsonStringify(parsed.data) !== canonicalJsonStringify(input)
      || canonicalJsonStringify(canonical.data) !== canonicalJsonStringify(input)) {
      return partialInput(descriptor, input, descriptor.surfaces.inputRun.typedInput);
    }
  }
  return sourceInput;
}

function publicFields({ descriptor, run, bindings, privateValues }: ProtectedSource, sourceInput: SourceInput): SourceInput {
  const surface = descriptor.surfaces.inputRun;
  if (sourceInput.state === "unavailable" && surface !== undefined && surface.typedInput === undefined) {
    const accepted: Record<string, JsonValue> = {};
    const safeInput = valueFreeProtectedData(run.input.parsed.value, bindings);
    for (const field of new Set(surface.parser.rules.map(rule => rule.emit))) {
      const value = atPath(run.input.parsed.value, field);
      const safe = atPath(safeInput, field);
      if (typeof value !== "string" || value.length === 0 || safe !== value || containsProtected(value, privateValues)) continue;
      if (rerunInputFieldAccepts(descriptor.input, field, value)
        && rerunInputFieldAccepts(descriptor.canonicalInput, field, value)) accepted[field] = value;
    }
    if (Object.keys(accepted).length > 0) sourceInput = { state: "partial", value: accepted, identityCopied: true };
  }
  return sourceInput;
}

type ProjectedInput = Pick<RerunValuesSnapshot, "sourceInput" | "failedDownloads">;

function documentInput({ run, checkpoints, lifecycle, descriptor }: ProtectedSource): ProjectedInput {
  const raw = run.input.raw;
  const parsed = descriptor.input.safeParse(raw);
  if (!parsed.success || canonicalJsonStringify(parsed.data) !== canonicalJsonStringify(run.input.parsed.value)) refuse("source-invalid");
  const downloaded = checkpoints.get("document-pdfs");
  if (lifecycle.outcome === "done" && downloaded !== undefined) {
    const { people } = CrmDownloadedPeopleSchema.parse(downloaded.output.value);
    const failed = people.flatMap(person => "problem" in person && person.problem !== "empty" ? [person.subject.value] : []);
    if (failed.length > 0) return { sourceInput: { state: "available", value: { people: failed.join("; ") } }, failedDownloads: failed.length };
  }
  const people = atPath(raw, "people");
  if (typeof people !== "string") refuse("source-invalid");
  return { sourceInput: { state: "available", value: { people } } };
}

export function projectedInput(source: ProtectedSource): ProjectedInput {
  const { descriptor, run } = source;
  let sourceInput = publicFields(source, initialInput(source));
  if (sourceInput.state === "available") {
    if (publishesCrmArchives(descriptor) && !source.older && source.bindings.length === 0) return documentInput(source);
    const binding = workbookInputBinding(descriptor.canonicalInput);
    if (binding?.sourceToIngress !== undefined) {
      const canonical = descriptor.canonicalInput.safeParse(sourceInput.value);
      if (canonical.success && canonicalJsonStringify(canonical.data) === canonicalJsonStringify(sourceInput.value))
        sourceInput = { state: "available", value: JsonValueSchema.parse(binding.sourceToIngress(canonical.data)) };
    }
  }
  if (sourceInput.state === "available" && descriptor.surfaces.uploadRun?.pdfInput !== undefined
    && !(acceptsExactly(descriptor.canonicalInput, run.input.parsed.value) && acceptsExactly(descriptor.input, sourceInput.value)))
    sourceInput = { state: "unavailable", reason: "incompatible" };
  return { sourceInput };
}
