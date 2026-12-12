import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema,
  IntakeTargetFieldIdSchema,
  WorkflowIdSchema,
  type Fingerprint,
} from "../../rules/identity/ids.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { CANONICAL_FIELDS } from "../fields/registry.js";
import { isCellCoercionError, type CellLocation } from "../fields/cell-coercion.js";
import { fieldOnPageKind, type OcrFieldSpec } from "./form-registry.js";
import type { SubmittedExtraction, SubmittedRecord, AdmittedRecord, AdmittedAnswer, AdmittedAnswerSchema, AdmittedRecordSchema } from "./extraction.js";

type RecordSchemas = { answer: typeof AdmittedAnswerSchema; record: typeof AdmittedRecordSchema };

function admitValue(spec: OcrFieldSpec, raw: string, location: CellLocation):
  { ok: true; value: string | boolean } | { ok: false; reason: string } {
  if (spec.canonicalFieldId === null) {
    const text = raw.trim();
    if (spec.localKind === "boolean") {
      if (/^(?:y|yes|true|signed|x|✓)$/i.test(text)) return { ok: true, value: true };
      if (/^(?:n|no|false|unsigned|blank)$/i.test(text)) return { ok: true, value: false };
      return { ok: false, reason: `${JSON.stringify(raw)} is not a yes/no answer` };
    }
    if (text.length === 0) return { ok: false, reason: "is blank" };
    return { ok: true, value: text };
  }
  const field = CANONICAL_FIELDS[spec.canonicalFieldId];
  try {
    const parsed: z.ZodSafeParseResult<unknown> = field.schema.safeParse(field.coerce(raw, location));
    if (!parsed.success) return { ok: false, reason: `did not satisfy the ${spec.canonicalFieldId} schema` };
    const value: unknown = parsed.data;
    return { ok: true, value: typeof value === "boolean" ? value : String(value) };
  } catch (error) {
    if (!isCellCoercionError(error)) throw error;
    return { ok: false, reason: error.reason };
  }
}

export function recordProblems(submission: SubmittedExtraction, fields: readonly OcrFieldSpec[], record: SubmittedRecord) {
  const problems: string[] = [];
  const declared = new Map(fields.map((spec) => [spec.path, spec]));
  const submitted = new Set(Object.keys(record.answers));
  for (const path of declared.keys()) {
    if (!submitted.has(path)) {
      problems.push(
        `${path} not answered — every declared field needs a value or one of `
        + "not-on-form / blank / illegible",
      );
    }
  }
  for (const path of submitted) {
    if (!declared.has(path)) problems.push(`${path} is not a field of the ${submission.formType} form`);
  }
  for (const [path, spec] of declared) {
    if (fieldOnPageKind(spec, submission.pageKind)) continue;
    const answer = record.answers[path];
    if (answer === undefined) continue;
    if (answer.state !== "absent" || answer.reason !== "not-on-form") {
      problems.push(
        `${path} is not on a ${submission.pageKind} page — the only truthful answer there is not-on-form`,
      );
    }
  }
  return problems;
}

function recordLocation(submission: SubmittedExtraction): CellLocation {
  return {
    workflow: WorkflowIdSchema.parse(`ocr-${submission.formType}`),
    readAt: submission.readAt,
    sourceRow: submission.sourcePage,
    header: submission.formType,
    targetFieldId: IntakeTargetFieldIdSchema.parse("ocrField"),
  };
}

export function admitRecord(
  submission: SubmittedExtraction,
  fields: readonly OcrFieldSpec[],
  record: SubmittedRecord,
  schemas: RecordSchemas,
): AdmittedRecord {
  const location = recordLocation(submission);
  const answers: AdmittedAnswer[] = [];
  const blockingPaths: string[] = [];
  for (const spec of fields) {
    const answer = record.answers[spec.path];
    const onThisKind = fieldOnPageKind(spec, submission.pageKind);
    if (answer.state === "absent") {
      answers.push(schemas.answer.parse({ state: "absent", path: spec.path, reason: answer.reason }));
      if (spec.mandatory && onThisKind) blockingPaths.push(spec.path);
      continue;
    }
    const admitted = admitValue(spec, answer.raw, { ...location, header: spec.path });
    if (!admitted.ok) {
      answers.push(schemas.answer.parse({
        state: "unreadable",
        path: spec.path,
        raw: answer.raw,
        reason: admitted.reason,
        confidence: answer.confidence,
      }));
      if (spec.mandatory) blockingPaths.push(spec.path);
      continue;
    }
    answers.push(schemas.answer.parse({
      state: "read",
      path: spec.path,
      raw: answer.raw,
      value: admitted.value,
      confidence: answer.confidence,
    }));
  }

  answers.sort((left, right) => left.path.localeCompare(right.path));
  return schemas.record.parse({
    answers,
    blockingPaths: blockingPaths.toSorted((left, right) => left.localeCompare(right)),
    answersFingerprint: answersFingerprint(answers),
  });
}

export function answersFingerprint(answers: readonly AdmittedAnswer[]): Fingerprint {
  const facts = answers
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .map((answer) => (answer.state === "read"
      ? { path: answer.path, state: answer.state, value: answer.value }
      : answer.state === "absent"
        ? { path: answer.path, state: answer.state, reason: answer.reason }
        : { path: answer.path, state: answer.state, raw: answer.raw }));
  return FingerprintSchema.parse(sha256Hex(`hrauto:ocr-answers:v1\0${canonicalJsonStringify(facts)}`));
}
