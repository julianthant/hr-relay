import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { OcrSourceUploadSchema } from "../../../models/ocr/review.js";
import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { JsonValueSchema, type JsonObject } from "../../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { RunInputPreview } from "./run-start-input-preview.js";

const PdfSourceSchema = OcrSourceUploadSchema.pick({ artifact: true, fileName: true });
type Pdf = { source: z.infer<typeof PdfSourceSchema>; readingId: string; original?: JsonObject };
export type PdfRunDraft = { files: readonly Pdf[]; asOf: string; reviewer: string; input?: JsonObject };
export type PdfRunPicks = Readonly<Record<string, string | boolean>>;
class WrongPdfType extends Error { constructor() { super("Choose valid PDF files."); } }
const refused = () => new Error(formatErrorCatalogFailure(createErrorCatalogFailure("OCR_SOURCE_REFUSED", {})).text);

export function pdfRunLaunchFields(surface: UploadRunSurface) {
  return surface.fields.map(field => {
    if (field.kind !== "select" && field.kind !== "boolean") throw new Error(`The Run dialog cannot offer the ${field.kind} launch field ${field.field}`);
    return field;
  });
}
export function pdfRunSwitchValue(field: Readonly<{ field: string; initial: boolean }>, picks: PdfRunPicks): boolean {
  const pick = picks[field.field];
  return typeof pick === "boolean" ? pick : field.initial;
}
export function pdfRunSelectValue(field: Readonly<{ field: string }>, picks: PdfRunPicks): string {
  const pick = picks[field.field];
  return typeof pick === "string" ? pick : "";
}
const OCR_FIELD = "extractWithOcr";
const ManualReadingSchema = z.object({ reading: z.object({ kind: z.literal("manual"), actorId: z.string() }) });
const readManually = (file: Pdf) => ManualReadingSchema.safeParse(file.original).success;
export function pdfRunOfferedFields(surface: UploadRunSurface, draft: PdfRunDraft | null) {
  return pdfRunLaunchFields(surface).filter(({ field }) => field !== OCR_FIELD || draft === null || !draft.files.some(readManually));
}
export function pdfRunReadingMode(surface: UploadRunSurface, draft: PdfRunDraft | null, picks: PdfRunPicks): "manual" | "off" | "subscription" {
  if (draft !== null && draft.files.length > 0 && draft.files.every(readManually)) return "manual";
  const field = pdfRunLaunchFields(surface).find(candidate => candidate.kind === "boolean" && candidate.field === OCR_FIELD);
  return field?.kind === "boolean" && !pdfRunSwitchValue(field, picks) ? "off" : "subscription";
}

export function pdfRunRequiresOcr(surface: UploadRunSurface, draft: PdfRunDraft | null, picks: PdfRunPicks, selected: readonly string[]): boolean {
  return (surface.ocrStep === undefined || selected.includes(surface.ocrStep)) && pdfRunReadingMode(surface, draft, picks) === "subscription";
}

export function pdfRunOcrFooter(surface: UploadRunSurface, draft: PdfRunDraft | null, picks: PdfRunPicks): string {
  return { manual: "Manual reading", off: "OCR off", subscription: "OCR on" }[pdfRunReadingMode(surface, draft, picks)];
}
export function unpickedPdfRunField(surface: UploadRunSurface, picks: PdfRunPicks) {
  return pdfRunLaunchFields(surface).flatMap(field => field.kind === "select" ? [field] : []).find(field => field.required && !field.options.some(option => option.value === picks[field.field])) ?? null;
}

function pickedLaunchValues(surface: UploadRunSurface, draft: PdfRunDraft, picks: PdfRunPicks) {
  return Object.fromEntries(pdfRunLaunchFields(surface).flatMap(field => {
    if (field.kind === "boolean") return draft.input !== undefined && picks[field.field] === undefined ? [] : [[field.field, pdfRunSwitchValue(field, picks)]];
    return field.options.some(option => option.value === picks[field.field]) ? [[field.field, picks[field.field]]] : [];
  }));
}

export function previewPdfRun(surface: UploadRunSurface, draft: PdfRunDraft | null, picks: PdfRunPicks = {}): RunInputPreview {
  const input = surface.pdfInput;
  if (input === undefined) throw refused();
  if (draft === null || draft.files.length === 0) return { entries: [], submissions: [], problem: null };
  const picked = pickedLaunchValues(surface, draft, picks);
  const unpicked = unpickedPdfRunField(surface, picks) !== null;
  if ("documentField" in input) return { entries: draft.files.map((_, index) => ({ index, sourceText: `PDF ${index + 1}` })), problem: null,
    submissions: unpicked ? [] : draft.files.map(({ source, readingId }) => JsonValueSchema.parse({ ...(draft.input ?? input.fixed), ...picked,
      [input.documentField]: source.artifact, [input.fileNameField]: source.fileName, [input.readingIdField]: readingId })) };
  return { entries: [{ index: 0, sourceText: draft.files.length === 1 ? "PDF 1" : "These PDFs" }], problem: null,
    submissions: unpicked ? [] : [JsonValueSchema.parse({
      ...draft.input, ...picked, [input.documentsField]: draft.files.map(({ source, readingId, original }) => ({ reading: { kind: "subscription" }, ...original, document: source.artifact, fileName: source.fileName, readingId })),
      [input.asOfField]: draft.asOf, [input.reviewerField]: draft.reviewer,
    })] };
}

const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

type PdfInputSpec = NonNullable<UploadRunSurface["pdfInput"]>;
type JsonRecord = z.infer<typeof JsonObjectSchema>;

function restoredDocuments(input: PdfInputSpec, record: JsonRecord) {
  if ("documentField" in input) return [{ ...record, document: record[input.documentField], fileName: record[input.fileNameField] }];
  return z.array(JsonObjectSchema).min(1).safeParse(record[input.documentsField]).data;
}

function restoredAbout(input: PdfInputSpec, record: JsonRecord) {
  const about = "documentField" in input ? { asOf: "", reviewer: "" } : { asOf: record[input.asOfField], reviewer: record[input.reviewerField] };
  return z.object({ asOf: z.string(), reviewer: z.string() }).safeParse(about).data;
}

function restoredFile(original: JsonRecord, record: JsonRecord, actorId: string): Pdf | null {
  const source = PdfSourceSchema.safeParse({ artifact: original.document, fileName: original.fileName }).data;
  const asserter = ManualReadingSchema.safeParse(original).data?.reading.actorId;
  if (source === undefined || asserter !== undefined && (asserter !== actorId || record[OCR_FIELD] === false)) return null;
  return { source, readingId: crypto.randomUUID(), original };
}

export function restorePdfRun(surface: UploadRunSurface, value: unknown, actorId: string): { draft: PdfRunDraft; picks: PdfRunPicks } | null {
  const input = surface.pdfInput, record = JsonObjectSchema.safeParse(value).data;
  if (input === undefined || record === undefined) return null;
  const documents = restoredDocuments(input, record);
  const about = restoredAbout(input, record);
  if (documents === undefined || about === undefined) return null;
  const files: Pdf[] = [];
  for (const original of documents) {
    const file = restoredFile(original, record, actorId);
    if (file === null) return null;
    files.push(file);
  }
  const picks = Object.fromEntries(pdfRunLaunchFields(surface).flatMap(({ field }) => {
    const pick = record[field];
    return typeof pick === "string" || typeof pick === "boolean" ? [[field, pick]] : [];
  }));
  return { draft: { files, ...about, input: record }, picks };
}

function checkPdfFiles(surface: UploadRunSurface, files: readonly File[]): void {
  const accepted = surface.accepts.find(accept => accept.mediaType === "application/pdf");
  for (const file of files) {
    if (accepted === undefined || !accepted.extensions.some(extension => file.name.toLowerCase().endsWith(extension))
      || file.type !== "" && file.type !== "application/pdf") throw new WrongPdfType();
    if (file.size === 0 || file.size > accepted.maxBytes) throw refused();
  }
}

async function uploadPdfs(client: DashboardClient, files: readonly File[], actorId: string, signal: AbortSignal): Promise<Pdf[]> {
  const uploaded: Pdf[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    const source = OcrSourceUploadSchema.parse(await client.uploadOcrSource({ fileName: file.name, bytes }, signal));
    if (source.uploadedBy !== actorId || source.fileName !== file.name || source.artifact.bytes !== file.size) throw refused();
    uploaded.push({ source, readingId: crypto.randomUUID() });
  }
  return uploaded;
}

function combinedDraft(previous: PdfRunDraft | null, uploaded: readonly Pdf[], owner: DashboardCommandBinding): PdfRunDraft {
  const combined = [...(previous?.files ?? []), ...uploaded];
  if (new Set(combined.map(file => file.source.artifact.sha256)).size !== combined.length) throw refused();
  return { files: combined, asOf: previous?.asOf ?? owner.authority.today, reviewer: previous?.reviewer ?? owner.authority.epoch.bootstrap.actor.label };
}

function pdfFailureText(cause: unknown): string {
  if (cause instanceof DashboardClientError) return "Could not upload the PDF";
  return cause instanceof WrongPdfType ? cause.message : refused().message;
}

export function usePdfRunInput(client: DashboardClient, binding: DashboardCommandBinding | undefined) {
  const [draft, setDraft] = useState<PdfRunDraft | null>(null);
  const draftRef = useRef(draft); draftRef.current = draft;
  const [picks, setPicks] = useState<PdfRunPicks>({});
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);
  const [failed, setFailed] = useState<{ surface: UploadRunSurface; files: readonly File[] } | null>(null);
  const scope = binding?.scope;
  const [identity, setIdentity] = useState({ client, scope });
  const authority = useRef(binding); authority.current = binding;
  const clearInput = useCallback(() => {
    setFailed(null); setLoading(false); setDraft(null); setPicks({}); setError(null);
  }, []);
  if (identity.client !== client || identity.scope !== scope) {
    setIdentity({ client, scope });
    clearInput();
  }
  const cancel = useCallback(() => { current.current?.abort(); current.current = null; }, []);
  const reset = useCallback(() => { cancel(); clearInput(); }, [cancel, clearInput]);
  useLayoutEffect(() => cancel, [client, scope, cancel]);
  const choose = useCallback(async (surface: UploadRunSurface, files: readonly File[]) => {
    const owner = authority.current;
    if (owner === undefined || owner.scope !== scope || owner.scope.client !== client || surface.pdfInput === undefined || current.current !== null) return;
    const operation = new AbortController(); current.current = operation; setFailed(null); setLoading(true); setError(null);
    try {
      checkPdfFiles(surface, files);
      const uploaded = await uploadPdfs(client, files, owner.scope.actorId, operation.signal);
      if (current.current !== operation || operation.signal.aborted || authority.current?.scope !== owner.scope) return;
      setDraft(combinedDraft(draftRef.current, uploaded, owner));
    } catch (cause) {
      if (current.current !== operation || operation.signal.aborted) return;
      if (cause instanceof DashboardClientError) setFailed({ surface, files });
      setError(pdfFailureText(cause));
    } finally { if (current.current === operation) { current.current = null; setLoading(false); } }
  }, [client, scope]);
  const restore = useCallback((restored: { draft: PdfRunDraft; picks: PdfRunPicks }) => { reset(); setDraft(restored.draft); setPicks(restored.picks); }, [reset]);
  return { draft, picks, restore, pick: (field: string, value: string | boolean) => setPicks(previous => ({ ...previous, [field]: value })), loading, error, reset, choose, retryable: error !== null && failed !== null, retry: () => { if (failed !== null) void choose(failed.surface, failed.files); }, clear: () => { setError(null); setDraft(previous => previous === null ? null : { ...previous, files: [] }); }, remove: (index: number) => {
    setError(null);
    setDraft(previous => previous === null ? null : { ...previous, files: previous.files.filter((_file, position) => position !== index) });
  } };
}
