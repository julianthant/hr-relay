import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import { OcrSourceUploadSchema } from "../../../models/ocr/review.js";
import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { JsonValueSchema, type JsonObject } from "../../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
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
    const response = await client.uploadOcrSource({ fileName: file.name, bytes }, signal);
    signal.throwIfAborted();
    const source = OcrSourceUploadSchema.parse(response);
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
type FailedPick = { surface: UploadRunSurface; files: readonly File[] };
type PdfState = { draft: PdfRunDraft | null; picks: PdfRunPicks; error: string | null; failed: FailedPick | null; operation: AbortController | null; generation: symbol };
const emptyPdfState = (): PdfState => ({ draft: null, picks: {}, error: null, failed: null, operation: null, generation: Symbol() });
function pdfStore(client: DashboardClient, scope: DashboardCommandBinding["scope"] | undefined, rerunSource: RerunLaunchSource | undefined) {
  let state = emptyPdfState();
  const listeners = new Set<() => void>();
  const update = (patch: Partial<PdfState>) => {
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  };
  return { client, scope, rerunSource, read: () => state, update,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    reset: (restored?: { draft: PdfRunDraft; picks: PdfRunPicks }) => {
      const previous = state.operation;
      update({ ...emptyPdfState(), ...restored });
      previous?.abort();
    } };
}

export function usePdfRunInput(client: DashboardClient, binding: DashboardCommandBinding | undefined, rerunSource?: RerunLaunchSource) {
  const scope = binding?.scope;
  const store = useMemo(() => pdfStore(client, scope, rerunSource), [client, scope, rerunSource]);
  const committed = useRef<typeof store | null>(null);
  useLayoutEffect(() => {
    committed.current = store;
    return () => {
      committed.current = null;
      const { operation } = store.read();
      if (operation === null) return;
      store.update({ operation: null });
      operation.abort();
    };
  }, [store]);
  const { draft, picks, operation: active, error, failed, generation } = useSyncExternalStore(store.subscribe, store.read, store.read);
  const current = () => committed.current === store && store.read().generation === generation;
  const reset = useCallback(() => committed.current?.reset(), []);
  const choose = async (surface: UploadRunSurface, files: readonly File[]) => {
    if (!current() || binding === undefined || binding.scope !== store.scope || binding.scope.client !== store.client || surface.pdfInput === undefined || store.read().operation !== null) return;
    const operation = new AbortController();
    store.update({ operation, failed: null, error: null });
    try {
      checkPdfFiles(surface, files);
      const uploaded = await uploadPdfs(store.client, files, binding.scope.actorId, operation.signal);
      if (current() && !operation.signal.aborted) store.update({ operation: null, draft: combinedDraft(store.read().draft, uploaded, binding) });
    } catch (cause) {
      if (current() && !operation.signal.aborted) store.update({ operation: null, error: pdfFailureText(cause), failed: cause instanceof DashboardClientError ? { surface, files } : null });
    }
  };
  const remove = (index?: number) => {
    const previous = store.read().draft;
    if (current()) store.update({ error: null, failed: null, draft: previous && { ...previous, files: index === undefined ? [] : previous.files.filter((_, i) => i !== index) } });
  };
  return { draft, picks, loading: active !== null, error, reset, choose, retryable: failed !== null,
    retry: () => { if (failed !== null && store.read().failed === failed) void choose(failed.surface, failed.files); },
    restore: (restored: { draft: PdfRunDraft; picks: PdfRunPicks }) => { if (current()) store.reset(restored); },
    pick: (field: string, value: string | boolean) => { if (current()) store.update({ picks: { ...store.read().picks, [field]: value } }); },
    clear: () => remove(), remove };
}
