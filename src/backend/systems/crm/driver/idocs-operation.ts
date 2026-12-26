import type { APIResponse, Page, Frame } from "playwright";
import { z } from "zod";
import { CrmSessionLost, CrmDownloadIssue, CrmSearchMiss, CrmDocumentIdentitySchema, CrmDocumentSubjectSchema,
  CrmIdocsBytesSchema, CrmIdocsReadInputSchema } from "../../../../models/systems/crm/documents.js";
import { chooseLatestHireRecord, searchCrmOnboardingOfferRows } from "./hire-operation.js";
import { completeCrmPdf, crmDocumentFileName, crmDocumentIndices, matchesCrmDocumentSubject } from "../../../../rules/crm-doc-download/documents.js";

const VIEWER_ORIGIN = "https://crickportal-ext.bfs.ucsd.edu";
const VIEWER_PATH = "/iDocsForSalesforce/Content/pdfjs/web/PDFjsViewer.aspx";
const DOCUMENT_PATH = "/iDocsForSalesforce/iDocsForSalesforceDocumentServer";
const BOUND_MS = 30_000;
const READY_COUNTER_TEXT = /^\s*(?:of\s+)?(0*[1-9]\d*)\s*$/u;

function viewer(frame: Frame): boolean {
  if (frame.url() === "") return false;
  const url = new URL(frame.url());
  return url.origin === VIEWER_ORIGIN && url.pathname === VIEWER_PATH && url.username === "" && url.password === "";
}

function assertDocumentRecord(assertCurrent: () => void, page: Page, recordId: string): void {
  assertCurrent();
  const location = new URL(page.url());
  if (location.origin !== "https://act-crm.my.site.com" || location.pathname !== "/hr/ONB_ViewOnboarding"
    || location.username !== "" || location.password !== "" || location.searchParams.get("id") !== recordId) throw new Error("CRM document record location changed");
}

async function readIdentity(assertCurrent: () => void, page: Page, recordId: string) {
  const field = async (label: string) => {
    assertDocumentRecord(assertCurrent, page, recordId);
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const locator = page.locator("th, td").filter({ hasText: new RegExp(`^\\s*${escaped}\\s*:?\\s*$`, "iu") }).locator("xpath=following-sibling::*[1][self::td]");
    await locator.first().waitFor({ state: "visible", timeout: BOUND_MS });
    assertDocumentRecord(assertCurrent, page, recordId);
    if (await locator.count() !== 1) throw new Error("CRM document identity field is not unique");
    const text = await locator.textContent();
    assertDocumentRecord(assertCurrent, page, recordId);
    if (text === null) throw new Error("CRM document identity field is unavailable");
    return text.trim() === "" ? null : text.trim();
  };
  return CrmDocumentIdentitySchema.parse({ recordId,
    eid: await field("UCPath Employee ID"), workEmail: await field("UCSD Email Address"), personalEmail: await field("Personal Email Address") });
}

export async function findCrmDocumentRecordOnPage(assertCurrent: () => void, page: Page,
  raw: z.input<typeof CrmDocumentSubjectSchema>): Promise<z.infer<typeof CrmDocumentIdentitySchema>> {
  const subject = CrmDocumentSubjectSchema.parse(raw);
  const rows = await searchCrmOnboardingOfferRows(assertCurrent, page, subject.value);
  const exact = [];
  for (const row of rows) {
    if (/rescinded|cancelled|canceled|withdrawn/iu.test(row.processStage)) continue;
    assertCurrent();
    await page.goto(row.recordUrl, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
    const identity = await readIdentity(assertCurrent, page, row.recordId);
    if (matchesCrmDocumentSubject(subject, identity)) exact.push({ row, identity });
  }
  if (exact.length === 0) throw new CrmSearchMiss("not-found");
  const selected = chooseLatestHireRecord(exact.map(value => value.row));
  const prior = exact.find(value => value.row.recordId === selected.recordId);
  if (prior === undefined) throw new Error("CRM selected document record has no identity evidence");
  assertCurrent();
  await page.goto(selected.recordUrl, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
  const current = await readIdentity(assertCurrent, page, selected.recordId);
  if (JSON.stringify(current) !== JSON.stringify(prior.identity)) throw new Error("CRM document record changed during selection");
  return current;
}

async function documentCount(frame: Frame, url: URL, count: string | null, assertRecord: () => void) {
  let total: number;
  if (count === null) {
    const counter = frame.locator("#numDocs");
    const readCount = async (): Promise<string | undefined> => {
      assertRecord();
      if (frame.url() !== url.href) throw new Error("CRM iDocs viewer changed");
      const matches = await counter.count();
      if (matches > 1) throw new Error("CRM iDocs count is unavailable");
      if (matches === 0) return undefined;
      const text = await counter.textContent({ timeout: BOUND_MS });
      return READY_COUNTER_TEXT.exec(text ?? "")?.[1];
    };
    let readyCount = await readCount();
    if (readyCount === undefined) {
      assertRecord();
      await counter.filter({ hasText: READY_COUNTER_TEXT }).first().waitFor({ state: "attached", timeout: BOUND_MS });
      readyCount = await readCount();
    }
    if (readyCount === undefined) throw new Error("CRM iDocs count is invalid");
    total = Number(readyCount);
  } else {
    if (!/^\d+$/u.test(count)) throw new Error("CRM iDocs count is invalid");
    total = Number(count);
  }
  return total;
}

async function findViewer(page: Page, assertRecord: () => void) {
  let frames = page.frames().filter(viewer);
  if (frames.length === 0) {
    await page.waitForEvent("framenavigated", { predicate: viewer, timeout: BOUND_MS });
    assertRecord();
    frames = page.frames().filter(viewer);
  }
  const frame = frames[0];
  if (frames.length !== 1 || frame === undefined) throw new Error("CRM iDocs viewer is missing or ambiguous");
  const url = new URL(frame.url()), hash = url.searchParams.get("h"), count = url.searchParams.get("c");
  if (hash === null || hash.trim() === "") throw new Error("CRM iDocs viewer has no document token");
  return { frame, url, hash, count };
}

async function readPdf(response: APIResponse, target: URL) {
  const status = response.status(), headers = response.headers();
  if (status === 401) throw new CrmSessionLost();
  if (response.url() !== target.href) throw new Error("CRM iDocs download response is not the requested document");
  if (status !== 200 || headers["content-range"] !== undefined) throw new CrmDownloadIssue("pdf", "CRM iDocs did not return a complete PDF");
  const body = await response.body();
  const length = headers["content-length"], encoding = headers["content-encoding"];
  const encoded = encoding !== undefined && encoding.trim().toLowerCase() !== "identity";
  if (!completeCrmPdf(body)
    || length !== undefined && (!/^\d+$/u.test(length) || !encoded && Number(length) !== body.length)) {
    throw new CrmDownloadIssue("pdf", "CRM iDocs response is not a complete PDF");
  }
  return body;
}

function assertSoleViewer(page: Page, frame: Frame, url: URL) {
  const current = page.frames().filter(viewer);
  if (frame.isDetached() || current.length !== 1 || current[0] !== frame || frame.url() !== url.href) throw new Error("CRM iDocs viewer changed");
}

export async function readCrmIdocsOnPage(assertCurrent: () => void, page: Page,
  raw: z.input<typeof CrmIdocsReadInputSchema>): Promise<z.infer<typeof CrmIdocsBytesSchema>> {
  const input = CrmIdocsReadInputSchema.parse(raw);
  const recordUrl = new URL("/hr/ONB_ViewOnboarding", "https://act-crm.my.site.com");
  recordUrl.searchParams.set("id", input.recordId);
  assertCurrent();
  await page.goto(recordUrl.href, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
  const assertRecord = () => assertDocumentRecord(assertCurrent, page, input.recordId);
  const identity = await readIdentity(assertCurrent, page, input.recordId);
  if (!matchesCrmDocumentSubject(input.subject, identity)) throw new CrmDownloadIssue("identity", "CRM document identity mismatch");
  assertRecord();
  const { frame, url, hash, count } = await findViewer(page, assertRecord);
  const total = await documentCount(frame, url, count, assertRecord);
  const assertViewer = () => {
    assertRecord();
    assertSoleViewer(page, frame, url);
  };
  assertViewer();
  if (total === 0 && input.docIndices === undefined) return CrmIdocsBytesSchema.parse({ identity, totalDocuments: 0, documents: [] });
  const indices = crmDocumentIndices(total, input.docIndices), documents = [];
  const names = new Set<string>();
  for (const index of indices) {
    assertViewer();
    const target = new URL(DOCUMENT_PATH, VIEWER_ORIGIN);
    target.searchParams.set("i", String(index));
    target.searchParams.set("h", hash);
    const response = await page.context().request.get(target.href, { timeout: BOUND_MS, maxRedirects: 0 });
    let primary: { error: unknown } | undefined;
    try {
      assertViewer();
      const body = await readPdf(response, target);
      assertViewer();
      const displayed = await readIdentity(assertCurrent, page, input.recordId);
      assertViewer();
      if (JSON.stringify(displayed) !== JSON.stringify(identity)) throw new CrmDownloadIssue("identity", "CRM document identity mismatch");
      const fileName = crmDocumentFileName(index, response.headers()["content-disposition"]), key = fileName.normalize("NFC").toLowerCase();
      if (names.has(key)) throw new CrmDownloadIssue("pdf", "CRM iDocs document filenames collide");
      names.add(key);
      documents.push({ index, fileName, bytes: new Uint8Array(body) });
    } catch (error) { primary = { error }; }
    try { await response.dispose(); }
    catch (error) { throw primary === undefined ? error : new AggregateError([primary.error, error], "CRM document response cleanup failed"); }
    if (primary !== undefined) throw primary.error;
  }
  assertViewer();
  return CrmIdocsBytesSchema.parse({ identity, totalDocuments: total, documents });
}
