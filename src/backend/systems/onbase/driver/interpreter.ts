import { createHash, randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { z } from "zod";
import { OnbaseImportError, OnbaseImportVerdictSchema, OnbaseKeywordsSchema, OnbasePreparedSchema, OnbaseTargetSchema,
  ONBASE_DISPLAYED_EID, ONBASE_DOCUMENT_NAME, ONBASE_DOCUMENT_TYPE, ONBASE_IMPORT_BUTTON, ONBASE_IMPORT_STAGED, onbaseImportKey, type OnbaseTarget } from "../../../../models/systems/onbase/import-document.js";
import { OnbaseLookupInput, OnbaseLookupReason, type OnbaseLookupResultValue } from "../../../../models/systems/onbase/read-documents.js";
import type { OnbaseDriver } from "../../../../models/ui/onbase.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { deriveIdempotencyKeyDigest } from "../../../../rules/write-safety/write-safety.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { ONBASE_UI_REGISTRY as ui } from "./ui-registry.js";

const CONTROL_MS = 10_000;
const KEYWORDS = [
  ["ucpathId", "UCPath ID", false], ["lastName", "Last Name", false], ["firstName", "First Name", false], ["documentName", "Document Name", false],
  ["departmentName", "Department Name", true], ["departmentCode", "Department Code", true], ["viceChancellor", "Vice Chancellor", true], ["viceChancellorCode", "Vice Chancellor Code", true],
] as const;
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function onbaseControls(assertCurrent: () => void, page: Page) {
  let dialogFailure: unknown;
  const current = () => { assertCurrent(); if (dialogFailure !== undefined) throw new OnbaseImportError("dialog-closure-unproved", { cause: dialogFailure }); };
  page.on("dialog", dialog => { void (dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(error => { dialogFailure = error; }); });
  const run = async <T>(operation: () => Promise<T>): Promise<T> => { current(); try { return await operation(); } finally { current(); } };
  const requireApp = () => {
    current(); const url = new URL(page.url());
    if (url.origin !== "https://ucsd.hylandcloud.com" || url.pathname !== "/251ids/NavPanel.aspx") throw new OnbaseImportError("application-unproved");
    return url;
  };
  const open = async (kind: "import" | "retrieval") => {
    requireApp();
    await run(() => ui.mainMenu(page).click({ timeout: CONTROL_MS }));
    await run(() => (kind === "import" ? ui.importMenu(page) : ui.retrievalMenu(page)).click({ timeout: CONTROL_MS }));
    requireApp(); recordBrowserAction("opened", `onbase.${kind}`);
  };
  const fileName = (target: OnbaseTarget) => `page-${target.pageSha256}.pdf`;
  const selection = async (control: Locator, expected: string) => {
    const selected = (await run(() => ui.selectedLabels(control).allTextContents())).map(value => value.trim());
    if (selected.length !== 1 || selected[0] !== expected) throw new OnbaseImportError("selection-read-back-mismatch");
  };
  const importSelections = async () => {
    const form = ui.form(page);
    await selection(ui.documentType(form), ONBASE_DOCUMENT_TYPE);
    await selection(ui.fileType(form), "PDF (.pdf)");
    await selection(ui.keyset(form), "Employee Lookup");
  };
  const keywords = async () => {
    const fields: Record<string, string> = {};
    for (const [key, label, combo] of KEYWORDS) fields[key] = (await run(() => ui.keyword(ui.form(page), label, combo).inputValue({ timeout: CONTROL_MS }))).trim();
    return OnbaseKeywordsSchema.parse(fields);
  };
  const queue = async (target: OnbaseTarget) => {
    const rows = ui.queueRows(ui.viewer(page));
    await run(() => rows.filter({ hasText: fileName(target) }).waitFor({ state: "visible", timeout: CONTROL_MS }));
    if (await run(() => rows.count()) !== 1 || await run(() => ui.queueRemove(ui.viewer(page)).count()) !== 1) throw new OnbaseImportError("upload-queue-not-single-page");
  };
  return { page, current, run, requireApp, open, fileName, selection, importSelections, keywords, queue };
}

type Controls = ReturnType<typeof onbaseControls>;

async function stageImport(controls: Controls, target: OnbaseTarget, source: { bytes: Uint8Array }) {
  const { page, run, open, fileName, queue, keywords, importSelections } = controls;
  await open("import");
  const form = ui.form(page), viewer = ui.viewer(page), remove = ui.queueRemove(viewer);
  const leftovers = await run(() => remove.count());
  for (let index = 0; index < leftovers; index++) {
    await run(() => remove.first().click({ timeout: CONTROL_MS }));
    await run(() => remove.nth(leftovers - index - 1).waitFor({ state: "hidden", timeout: CONTROL_MS }));
  }
  if (await run(() => remove.count()) !== 0) throw new OnbaseImportError("upload-queue-not-empty");
  await run(() => ui.documentType(form).selectOption({ label: ONBASE_DOCUMENT_TYPE }, { timeout: CONTROL_MS }));
  await run(() => ui.fileType(form).selectOption({ label: "PDF (.pdf)" }, { timeout: CONTROL_MS }));
  await run(() => ui.keyset(form).selectOption({ label: "Employee Lookup" }, { timeout: CONTROL_MS }));
  await run(() => ui.clearKeywords(form).click({ timeout: CONTROL_MS }));
  for (const [, label, combo] of KEYWORDS) if ((await run(() => ui.keyword(form, label, combo).inputValue({ timeout: CONTROL_MS }))).trim() !== "") throw new OnbaseImportError("keywords-not-cleared");
  await run(() => ui.fileInput(form).setInputFiles({ name: fileName(target), mimeType: "application/pdf", buffer: Buffer.from(source.bytes) }));
  await queue(target);
  await run(() => ui.lookup(form).click({ timeout: CONTROL_MS }));
  const dialog = ui.lookupDialog(page), lookup = ui.lookupForm(page);
  await run(() => dialog.waitFor({ state: "visible", timeout: CONTROL_MS }));
  await run(() => ui.keyword(lookup, "UCPath ID").fill(target.ucpathId, { timeout: CONTROL_MS }));
  await run(() => ui.findEmployee(lookup).click({ timeout: CONTROL_MS }));
  const select = ui.selectEmployee(page);
  await run(() => select.and(ui.enabled(page)).or(ui.noEmployee(page)).first().waitFor({ state: "visible", timeout: 20_000 }));
  if (await run(() => ui.noEmployee(page).isVisible())) throw new OnbaseImportError("employee-keyset-no-match");
  await run(() => select.click({ timeout: CONTROL_MS }));
  await run(() => dialog.waitFor({ state: "hidden", timeout: CONTROL_MS }));
  const lastName = await run(() => ui.keyword(form, "Last Name").elementHandle());
  if (lastName === null) throw new OnbaseImportError("keyset-autofill-unproved");
  try {
    const frame = await run(() => lastName.ownerFrame());
    if (frame === null) throw new OnbaseImportError("keyset-autofill-unproved");
    await run(() => frame.waitForFunction(element => element instanceof HTMLInputElement && element.value.trim().length > 0, lastName, { timeout: CONTROL_MS }));
  } finally { await lastName.dispose(); }
  await run(() => ui.keyword(form, "Document Name").fill(ONBASE_DOCUMENT_NAME, { timeout: CONTROL_MS }));
  const values = await keywords();
  if (values.ucpathId !== target.ucpathId) throw new OnbaseImportError("selected-employee-mismatch");
  await importSelections();
  await queue(target);
  await run(() => ui.importButton(form).and(ui.enabled(form)).waitFor({ state: "visible", timeout: CONTROL_MS }));
  return values;
}

async function searchSaved({ page, run, open, selection }: Controls, target: Pick<OnbaseTarget, "ucpathId"> & { requireName: boolean }) {
  await open("retrieval");
  const form = ui.form(page), viewer = ui.viewer(page);
  await run(() => ui.retrievalTypes(form).selectOption({ label: ONBASE_DOCUMENT_TYPE }, { timeout: CONTROL_MS }));
  await run(() => ui.clearKeywords(form).click({ timeout: CONTROL_MS }));
  for (const [, label, combo] of KEYWORDS) if ((await run(() => ui.keyword(form, label, combo).inputValue({ timeout: CONTROL_MS }))).trim() !== "") throw new OnbaseImportError("retrieval-keywords-not-cleared");
  await run(() => ui.keyword(form, "UCPath ID").fill(target.ucpathId, { timeout: CONTROL_MS }));
  if (target.requireName) await run(() => ui.keyword(form, "Document Name").fill(ONBASE_DOCUMENT_NAME, { timeout: CONTROL_MS }));
  const filters = async () => {
    await selection(ui.retrievalTypes(form), ONBASE_DOCUMENT_TYPE);
    for (const [key, label, combo] of KEYWORDS) {
      const expected = key === "ucpathId" ? target.ucpathId : key === "documentName" && target.requireName ? ONBASE_DOCUMENT_NAME : "";
      if ((await run(() => ui.keyword(form, label, combo).inputValue({ timeout: CONTROL_MS }))).trim() !== expected) throw new OnbaseImportError("retrieval-filter-mismatch");
    }
  };
  await filters();
  await run(() => ui.resultCount(viewer).waitFor({ state: "hidden", timeout: CONTROL_MS }));
  await run(() => ui.search(form).click({ timeout: CONTROL_MS }));
  await run(() => ui.resultCount(viewer).waitFor({ state: "visible", timeout: CONTROL_MS }));
  await filters();
  return { viewer, filters };
}

function pdfBodyEnd(body: Buffer): number {
  let end = body.length;
  while (end > 0) {
    const value = body[end - 1];
    if (value !== 0x00 && value !== 0x09 && value !== 0x0a && value !== 0x0c && value !== 0x0d && value !== 0x20) break;
    end -= 1;
  }
  return end;
}

function completeSavedPdf(bytes: Uint8Array): boolean {
  const body = Buffer.from(bytes), end = pdfBodyEnd(body);
  if (end < 10 || !body.subarray(0, 5).equals(Buffer.from("%PDF-")) || !body.subarray(end - 5, end).equals(Buffer.from("%%EOF"))) return false;
  return body.subarray(Math.max(0, end - 1024), end - 5).includes(Buffer.from("startxref"));
}

function declaredPdfLength(headers: Record<string, string>): number | undefined {
  const raw = headers["content-length"];
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw new OnbaseImportError("saved-pdf-unreadable");
  return Number(raw);
}

function encodedPdfBody(headers: Record<string, string>): boolean {
  const encoding = headers["content-encoding"]?.trim().toLowerCase();
  return encoding !== undefined && encoding !== "" && encoding !== "identity";
}

function pdfPrefix(bytes: Uint8Array): boolean {
  return Buffer.from(bytes).subarray(0, 5).equals(Buffer.from("%PDF-"));
}

function lengthMatchedDifferentPage(headers: Record<string, string>, bytes: Uint8Array): boolean {
  const declared = declaredPdfLength(headers);
  if (encodedPdfBody(headers) || declared === undefined) return false;
  if (declared !== bytes.length || !pdfPrefix(bytes)) throw new OnbaseImportError("saved-pdf-unreadable");
  return true;
}

async function matchesPdf({ page, run, requireApp }: Controls, row: Locator, target: Pick<OnbaseTarget, "pageSha256">) {
  const href = await run(() => ui.download(row).getAttribute("href"));
  if (href === null) throw new OnbaseImportError("saved-pdf-link-missing");
  const base = requireApp(), url = new URL(href, base);
  if (url.origin !== base.origin || !url.pathname.startsWith("/251ids/") || url.username !== "" || url.password !== "") throw new OnbaseImportError("saved-pdf-link-foreign");
  const response = await run(() => page.context().request.get(url.href, { maxRedirects: 0, timeout: CONTROL_MS }));
  try {
    const headers = response.headers();
    if (response.status() !== 200 || headers["content-type"]?.split(";")[0]?.trim() !== "application/pdf") throw new OnbaseImportError("saved-pdf-unreadable");
    const bytes = await run(() => response.body());
    if (digest(bytes) === target.pageSha256) return true;
    if (lengthMatchedDifferentPage(headers, bytes)) return false;
    if (!completeSavedPdf(bytes)) throw new OnbaseImportError("saved-pdf-unreadable");
    return false;
  } finally { await response.dispose(); }
}

async function unchangedResults({ run }: Controls, viewer: ReturnType<typeof ui.viewer>, rows: Locator,
  previous: { count: number; status: string; headers: string[]; census: string[][] }) {
  const { count, status, headers, census } = previous;
  if (await run(() => rows.count()) !== count || (await run(() => ui.resultCount(viewer).innerText())).trim() !== status
    || canonicalJsonStringify((await run(() => ui.resultHeaders(viewer).allTextContents())).map(value => value.trim())) !== canonicalJsonStringify(headers)) return false;
  for (let index = 0; index < count; index++) if (canonicalJsonStringify((await run(() => ui.resultCells(rows.nth(index)).allTextContents())).map(value => value.trim())) !== canonicalJsonStringify(census[index])) return false;
  return true;
}

function savedDocument(fields: string[], headers: string[], cells: string[], target: Pick<OnbaseTarget, "ucpathId"> & { requireName: boolean }) {
  const [documentId, documentType, ucpathId, documentName] = fields.map(field => cells[headers.indexOf(field)]);
  if (ucpathId !== target.ucpathId || documentType !== ONBASE_DOCUMENT_TYPE ||
      target.requireName && documentName !== ONBASE_DOCUMENT_NAME || !/^[1-9]\d*$/u.test(documentId ?? "")) {
    throw new OnbaseImportError("retrieval-subject-mismatch");
  }
  return { documentId, documentType, ucpathId, documentName };
}

async function searchDocuments(controls: Controls, target: Pick<OnbaseTarget, "ucpathId"> & { requireName: boolean }) {
  const { run } = controls;
  const incomplete = (reason: z.output<typeof OnbaseLookupReason>) => ({ state: "unknown" as const, reason });
  const { viewer, filters } = await searchSaved(controls, target);
  const status = (await run(() => ui.resultCount(viewer).innerText())).trim();
  const total = /^(\d+) documents? found\.?$/iu.exec(status);
  if (total === null || !Number.isSafeInteger(Number(total[1]))) return incomplete("retrieval-completeness-unproved");
  const rows = ui.resultRows(viewer);
  const count = await run(() => rows.count());
  if (count !== Number(total[1])) return incomplete("retrieval-incomplete");
  const headers = (await run(() => ui.resultHeaders(viewer).allTextContents())).map(value => value.trim());
  const fields = ["Document ID", "Document Type", "UCPath ID", "Document Name"];
  if (fields.some(field => headers.filter(header => header === field).length !== 1)) return incomplete("retrieval-columns-unproved");
  const documents = [];
  const census: string[][] = [], documentIds = new Set<string>();
  for (let index = 0; index < count; index++) {
    const row = rows.nth(index), cells = (await run(() => ui.resultCells(row).allTextContents())).map(value => value.trim());
    census.push(cells);
    const { documentId, documentType, ucpathId, documentName } = savedDocument(fields, headers, cells, target);
    if (documentId === undefined || documentIds.has(documentId)) return incomplete("retrieval-document-id-duplicated");
    documentIds.add(documentId);
    documents.push({ documentId, documentType, documentName, ucpathId });
  }
  const unchanged = async () => {
    await filters();
    return unchangedResults(controls, viewer, rows, { count, status, headers, census });
  };
  if (!await unchanged()) return incomplete("retrieval-changed");
  return { state: "complete" as const, documents, rows, unchanged };
}

async function readDocuments(controls: Controls, target: Pick<OnbaseTarget, "ucpathId"> & Partial<Pick<OnbaseTarget, "pageSha256">>) {
  const search = await searchDocuments(controls, { ucpathId: target.ucpathId, requireName: target.pageSha256 !== undefined });
  if (search.state === "unknown") return search;
  if (target.pageSha256 === undefined) return { state: "complete" as const, proofs: search.documents };
  const proofs = [];
  for (const [index, document] of search.documents.entries()) {
    if (await matchesPdf(controls, search.rows.nth(index), { pageSha256: target.pageSha256 })) proofs.push(document);
  }
  if (!await search.unchanged()) return { state: "unknown" as const, reason: "retrieval-changed" as const };
  return { state: "complete" as const, proofs };
}

function savedImportReader(controls: Controls, clock: Clock): OnbaseDriver["readSavedImport"] {
  return async input => {
    const target = OnbaseTargetSchema.parse(input);
    const queryDigest = sha256Hex(canonicalJsonStringify({ type: ONBASE_DOCUMENT_TYPE, name: ONBASE_DOCUMENT_NAME, ucpathId: target.ucpathId, pageSha256: target.pageSha256 }));
    const result = await readDocuments(controls, target);
    if (result.state === "unknown") return OnbaseImportVerdictSchema.parse({ ...result, observedAt: clock.now().toISOString() });
    const proofs = result.proofs.map(proof => ({ ...proof, pageSha256: target.pageSha256, source: "retrieval-pdf-read-back" }));
    const observedAt = clock.now().toISOString();
    if (proofs.length > 1) return OnbaseImportVerdictSchema.parse({ state: "ambiguous", matches: proofs.length, observedAt, queryDigest,
      evidence: proofs.map(() => `observation:${randomUUID()}`) });
    if (proofs.length === 1) return OnbaseImportVerdictSchema.parse({ state: "present", proof: proofs[0] });
    recordBrowserAction("read", "onbase.retrieval.pdf");
    return OnbaseImportVerdictSchema.parse({ state: "absent", evidence: { idempotencyKeyDigest: deriveIdempotencyKeyDigest("onbase", onbaseImportKey(target)),
      source: "onbase.retrieval.saved-document", sourceState: "onbase.retrieval.complete", observedAt, queryDigest, evidenceRef: `observation:${randomUUID()}` } });
  };
}

async function lookupDocuments(controls: Controls, input: Parameters<OnbaseDriver["lookupDocuments"]>[0]): Promise<OnbaseLookupResultValue> {
  const target = OnbaseLookupInput.parse(input);
  const comparisonMode = target.pageSha256 === undefined ? "document-presence" : "exact-page";
  try {
    const result = await readDocuments(controls, { ucpathId: target.emplId, ...target.pageSha256 === undefined ? {} : { pageSha256: target.pageSha256 } });
    if (result.state === "unknown") return { ...result, comparisonMode };
    const matches = result.proofs.length;
    if (matches === 0) return comparisonMode === "exact-page" ? { state: "exact-page-absent", comparisonMode } : { state: "absent", comparisonMode };
    if (comparisonMode === "exact-page") return matches === 1 ? { state: "exact-page-present", comparisonMode, matches } : { state: "ambiguous", comparisonMode, matches };
    return { state: "present", comparisonMode, matches };
  } catch (error) {
    controls.current();
    if (error instanceof OnbaseImportError) {
      const reason = OnbaseLookupReason.safeParse(error.reason);
      return { state: "unknown", comparisonMode, reason: reason.success ? reason.data : "retrieval-unavailable" };
    }
    if (error instanceof Error && error.name === "TimeoutError") return { state: "unknown", comparisonMode, reason: "retrieval-unavailable" };
    throw error;
  }
}

export function createOnbaseDriver(assertCurrent: () => void, page: Page, clock: Clock): OnbaseDriver {
  let payload: Readonly<{ key: string; bytes: Uint8Array }> | undefined;
  let prepared: Readonly<{ key: string; keywords: z.output<typeof OnbaseKeywordsSchema> }> | undefined;
  const controls = onbaseControls(assertCurrent, page);
  const { current, run, requireApp, importSelections, queue, keywords } = controls;
  const driver: OnbaseDriver = {
    system: "onbase",
    bindSourcePage(input, bytes) {
      current(); const target = OnbaseTargetSchema.parse(input);
      if (digest(bytes) !== target.pageSha256) throw new OnbaseImportError("page-digest-mismatch");
      payload = { key: onbaseImportKey(target), bytes: Uint8Array.from(bytes) }; prepared = undefined;
    },
    async read(id) {
      requireApp();
      if (id !== ONBASE_DISPLAYED_EID) throw new OnbaseImportError("observation-not-supported");
      return run(() => ui.keyword(ui.form(page), "UCPath ID").inputValue({ timeout: CONTROL_MS }));
    },
    async prepareImport(input) {
      const target = OnbaseTargetSchema.parse(input), source = payload;
      prepared = undefined;
      if (source === undefined || source.key !== onbaseImportKey(target) || digest(source.bytes) !== target.pageSha256) throw new OnbaseImportError("page-payload-unavailable");
      const values = await stageImport(controls, target, source);
      prepared = { key: onbaseImportKey(target), keywords: values };
      recordBrowserAction("typed", "onbase.import.keywords");
      return OnbasePreparedSchema.parse({ stagedPageState: ONBASE_IMPORT_STAGED, observedEid: values.ucpathId, pageSha256: target.pageSha256, keywords: values });
    },
    async commitImport(input, capability) {
      current(); assertMintedMutationCapability(capability); requireApp();
      const target = OnbaseTargetSchema.parse(input), staging = prepared;
      if (staging === undefined || staging.key !== onbaseImportKey(target) || canonicalJsonStringify(await keywords()) !== canonicalJsonStringify(staging.keywords)) throw new OnbaseImportError("staged-form-changed");
      await importSelections();
      await queue(target);
      prepared = undefined;
      await run(() => clickWithMutationCapability(capability, ui.importButton(ui.form(page)), CONTROL_MS));
      recordBrowserAction("clicked", "onbase.import.save");
      return { elementId: ONBASE_IMPORT_BUTTON, effect: "external-commit", performed: true };
    },
    readSavedImport: savedImportReader(controls, clock),
    lookupDocuments: input => lookupDocuments(controls, input),
  };
  return Object.freeze(driver);
}
