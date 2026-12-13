import { protectedDeclarationPaths, type ProtectedInputDeclaration } from "../models/write-safety/protected-input.js";
import { z } from "zod";
import { canonicalInputSamples } from "../models/workflow/canonical-input.js";
import { CompletionConsumptionSpecSchema } from "../models/workflow/completion.js";
import { entryRuleFields, parseInputRunText, toRawSubmission } from "../models/workflow/ingress.js";
import type { InputRunSurface, WorkflowSurfaces } from "../models/workflow/ingress.js";
import { InputSubjectSchema } from "../models/workflow/presentation.js";
import { assertSchemaOffersPath } from "../models/validation/contract-boundary.js";
import { assertUnique } from "./workflow-projections.js";
import type { Declaration } from "./workflow-validation.js";

function assertInputRunExamples(id: string, input: z.ZodType, inputRun: InputRunSurface, protectedInputs: readonly ProtectedInputDeclaration[]): void {
  const examples = inputRun.examples;
  if (examples === undefined) return;
  assertUnique(id, "input-run example keys", examples.map((example) => example.key));
  for (const example of examples) {
    const entries = (() => {
      try {
        return parseInputRunText(inputRun.parser, example.text);
      } catch (error) {
        throw new Error(
          `${id}: input-run example "${example.key}" does not parse under this surface's own parser: `
          + (error instanceof Error ? error.message : String(error)),
          { cause: error },
        );
      }
    })();
    for (const entry of entries) {
      const parsed = input.safeParse(toRawSubmission(entry));
      if (!parsed.success && !parsed.error.issues.every((issue) => issue.code === "invalid_type"
        && issue.path.length === 1 && protectedInputs.some((declaration) => protectedDeclarationPaths(declaration).includes(String(issue.path[0]))))) {
        throw new Error(
          `${id}: input-run example "${example.key}" entry ${String(entry.index + 1)} ("${entry.sourceText}") `
          + `is refused by this workflow's own input schema: ${parsed.error.message}`,
        );
      }
    }
  }
}

function assertSurfaceFields(id: string, input: z.ZodType, surfaces: WorkflowSurfaces, protectedInputs: readonly ProtectedInputDeclaration[]): void {
  const inputRun = surfaces.inputRun;
  if (inputRun !== undefined) {
    const ruleFields = inputRun.parser.rules.flatMap(entryRuleFields);
    const constants = [...inputRun.parser.constants ?? [], ...inputRun.parser.rules.flatMap(rule => rule.constants ?? [])];
    for (const field of ruleFields) assertSchemaOffersPath(input, field, `${id}: input-run parser rule`);
    for (const constant of constants) {
      assertSchemaOffersPath(input, constant.field, `${id}: input-run parser constant`);
    }
    assertProtectedFields({ id, input, protectedInputs }, ruleFields, constants);
    assertInputRunExamples(id, input, inputRun, protectedInputs);
  }
  assertUploadFields(id, input, surfaces.uploadRun);
}

function assertProtectedFields(
  { id, input, protectedInputs }: { id: string; input: z.ZodType; protectedInputs: readonly ProtectedInputDeclaration[] },
  ruleFields: readonly string[], constants: readonly { field: string }[],
): void {
  for (const declaration of protectedInputs) {
    for (const inputPath of protectedDeclarationPaths(declaration)) {
      assertSchemaOffersPath(input, inputPath, `${id}: protected input`);
      if (ruleFields.includes(inputPath) || constants.some((constant) => constant.field === inputPath)) {
        throw new Error(`${id}: protected input ${inputPath} cannot be supplied by the browser parser`);
      }
    }
  }
}

function assertUploadFields(id: string, input: z.ZodType, uploadRun: WorkflowSurfaces["uploadRun"]): void {
  if (uploadRun === undefined) return;
  if (uploadRun.pdfInput !== undefined) {
    const pdfInput = uploadRun.pdfInput;
    const fields = "documentsField" in pdfInput ? Object.values(pdfInput) : [pdfInput.documentField, pdfInput.fileNameField, pdfInput.readingIdField, ...Object.keys(pdfInput.fixed)];
    for (const field of fields) assertSchemaOffersPath(input, field, `${id}: PDF input`);
    if ("fixed" in pdfInput && input instanceof z.ZodObject) {
      const shape: Readonly<Record<string, z.ZodType | undefined>> = (input as z.ZodObject<Readonly<Record<string, z.ZodType>>>).shape;
      assertFixedFields(id, shape, pdfInput.fixed);
    }
    if (uploadRun.accepts.some(accept => accept.mediaType !== "application/pdf")) throw new Error(`${id}: PDF input requires PDF files`);
  }
  for (const field of uploadRun.fields) {
    assertSchemaOffersPath(input, field.field, `${id}: upload field`);
  }
}

export function assertWorkflowInputs<I extends z.ZodType>(id: string, spec: Declaration<I>) {
  for (const preset of spec.presets ?? []) {
    if (preset.label.trim().length === 0) throw new Error(`${id}: preset "${preset.id}" has no label`);
    spec.flow.input.parse(preset.value);
  }
  assertUnique(id, "preset ids", (spec.presets ?? []).map((preset) => preset.id));

  const consumes = spec.completionConsumes ?? [];
  for (const consumption of consumes) CompletionConsumptionSpecSchema.parse(consumption);
  if (consumes.length > 1) {
    throw new Error(`${id}: a coordinator declares at most one completion consumption rule`);
  }

  assertSurfaceFields(id, spec.flow.input, spec.surfaces, spec.protectedInputs ?? []);
  assertSamples(id, spec);
}

function assertSamples<I extends z.ZodType>(id: string, spec: Declaration<I>) {
  for (const [index, sample] of canonicalInputSamples(spec.canonicalInput).entries()) {
    const parsed = spec.canonicalInput.parse(sample);
    const where = `${id}: canonical input sample ${String(index)}`;
    const matchKey = spec.identity.matchKey(parsed);
    if (matchKey.trim().length === 0) throw new Error(`${where} produced an empty match key`);
    if (spec.identity.matchKey(parsed) !== matchKey) {
      throw new Error(`${where} match key is not stable across two calls`);
    }
    if (spec.presentation.title(parsed).trim().length === 0) {
      throw new Error(`${where} produced an empty presentation title`);
    }
    const subtitle = spec.presentation.subtitle?.(parsed);
    if (subtitle !== undefined && subtitle.trim().length === 0) {
      throw new Error(`${where} produced an empty presentation subtitle`);
    }
    if (typeof spec.inputSubject === "function") InputSubjectSchema.parse(spec.inputSubject(parsed));
  }
}

function assertFixedFields(id: string, shape: Readonly<Record<string, z.ZodType | undefined>>, fixed: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(fixed)) if (shape[field]?.safeParse(value).success !== true) throw new Error(`${id}: PDF input fixed value ${field} is invalid`);
}
