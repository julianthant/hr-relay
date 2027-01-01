import type { APIResponse, Page, Frame, Route } from "playwright";
import { z } from "zod";
import { CrmSessionLost, CrmDownloadIssue, CrmSearchMiss, CrmDocumentIdentitySchema, CrmDocumentSubjectSchema,
  CrmIdocsBytesSchema, CrmIdocsReadInputSchema } from "../../../../models/systems/crm/documents.js";
import { chooseLatestHireRecord, searchCrmOnboardingOfferRows } from "./hire-operation.js";
import { completeCrmPdf, crmDocumentFileName, crmDocumentIndices, matchesCrmDocumentSubject, sameCrmDocumentIdentity } from "../../../../rules/crm-doc-download/documents.js";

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
    || location.username !== "" || location.password !== "" || location.searchParams.getAll("id").length !== 1
    || location.searchParams.get("id") !== recordId) throw identityIssue();
}

function identityIssue() {
  return new CrmDownloadIssue("identity", "CRM document identity mismatch");
}

const identityLabels = ["Employee First Name", "Employee Last Name", "UCPath Employee ID", "UCSD Email Address", "Personal Email Address"];

async function readIdentity(assertCurrent: () => void, page: Page, recordId: string) {
  assertDocumentRecord(assertCurrent, page, recordId);
  const fields = await page.locator("th, td").evaluateAll((cells, labels) => {
    const field = {
      normalize(text: string) {
        return text.trim().replace(/\s*:$/u, "").toLowerCase();
      },
      displayed(cell: Element) {
        if (!(cell instanceof HTMLElement) || cell.isContentEditable) return undefined;
        const visible = { visibilityProperty: true, opacityProperty: true };
        if (!cell.checkVisibility(visible)) return undefined;
        for (const child of Array.from(cell.querySelectorAll("*"))) {
          if (!child.matches("span, a, b, strong, em, i, label") || child.matches("[role], [contenteditable]") || !child.checkVisibility(visible)) return undefined;
        }
        const text = cell.innerText.trim();
        return text === cell.textContent?.trim() ? text : undefined;
      },
    };
    return labels.map(label => {
      const key = field.normalize(label);
      const matches = cells.filter(cell => field.normalize(cell.textContent ?? "") === key
        || cell instanceof HTMLElement && field.normalize(cell.innerText) === key);
      const heading = matches[0], value = heading?.nextElementSibling;
      if (matches.length !== 1 || !heading || value?.tagName !== "TD" || field.normalize(field.displayed(heading) ?? "") !== key) return undefined;
      const text = field.displayed(value);
      return text === "" ? null : text;
    });
  }, identityLabels);
  assertDocumentRecord(assertCurrent, page, recordId);
  const [firstName, lastName, eid, workEmail, personalEmail] = fields;
  const result = CrmDocumentIdentitySchema.safeParse({ recordId, eid, workEmail, personalEmail });
  if (!firstName || !lastName || !result.success) throw identityIssue();
  return { firstName, lastName, identity: result.data };
}

type Evidence = Awaited<ReturnType<typeof readIdentity>>;

async function confirmIdentity(assertCurrent: () => void, page: Page, expected: Evidence) {
  const current = await readIdentity(assertCurrent, page, expected.identity.recordId);
  if (JSON.stringify(current) !== JSON.stringify(expected)) throw identityIssue();
}

async function clearDocumentPage(assertCurrent: () => void, page: Page) {
  assertCurrent();
  const location = new URL(page.url());
  if (location.origin !== "https://act-crm.my.site.com" || !["/hr/ONB_ViewOnboarding", "/hr/ONB_SearchOnboardings"].includes(location.pathname)) {
    throw new CrmSessionLost("CRM document page is no longer selected");
  }
  await page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'">`, { timeout: BOUND_MS });
  assertCurrent();
}

function iDocsRequest(url: URL) {
  return url.origin === VIEWER_ORIGIN && (url.pathname === VIEWER_PATH || url.pathname === DOCUMENT_PATH);
}

function documentGuard(assertCurrent: () => void, page: Page, lookup: boolean) {
  const proof = Promise.withResolvers<Evidence | undefined>();
  const failure = new AbortController();
  let admitted = false;
  let closed = false;
  const handle = async (route: Route) => {
    const request = route.request(), url = new URL(request.url());
    if (lookup || closed || url.pathname !== VIEWER_PATH || !request.isNavigationRequest() || request.method() !== "GET") return route.abort();
    const expected = await proof.promise;
    if (closed || !expected) return route.abort();
    if (admitted) {
      failure.abort(new Error("CRM iDocs viewer is ambiguous"));
      return route.abort();
    }
    admitted = true;
    try {
      if (request.frame().parentFrame() !== page.mainFrame()) throw new Error("CRM iDocs viewer is not on the selected record");
      await confirmIdentity(assertCurrent, page, expected);
    } catch (error) {
      failure.abort(error);
      return route.abort();
    }
    if (closed || failure.signal.aborted) return route.abort();
    return route.fallback();
  };
  return {
    handle,
    release(this: void, evidence: Evidence) {
      proof.resolve(evidence);
      return failure.signal;
    },
    block() {
      closed = true;
      proof.resolve(undefined);
    },
  };
}

const blockedPages = new WeakMap<Page, Set<ReturnType<typeof documentGuard>["handle"]>>();

async function withDocumentRoutes<T>(assertCurrent: () => void, page: Page, lookup: boolean,
  run: (release: (proof: Evidence) => AbortSignal) => Promise<T>) {
  const guard = documentGuard(assertCurrent, page, lookup);
  assertCurrent();
  await page.route(iDocsRequest, guard.handle);
  const previous = blockedPages.get(page);
  if (previous) {
    try {
      for (const handle of previous) {
        assertCurrent();
        await page.unroute(iDocsRequest, handle);
        previous.delete(handle);
      }
      assertCurrent();
      blockedPages.delete(page);
    } catch (cause) {
      guard.block();
      previous.add(guard.handle);
      throw new CrmSessionLost("CRM document route reset failed", { cause });
    }
  }
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await run(guard.release) };
  } catch (error) {
    outcome = { error };
  }
  guard.block();
  try {
    await clearDocumentPage(assertCurrent, page);
    await page.unroute(iDocsRequest, guard.handle);
  } catch (error) {
    blockedPages.set(page, new Set([guard.handle]));
    const cause = "error" in outcome ? new AggregateError([outcome.error, error], "CRM document read and cleanup failed") : error;
    throw new CrmSessionLost("CRM document cleanup failed", { cause });
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

export async function findCrmDocumentRecordOnPage(assertCurrent: () => void, page: Page,
  raw: z.input<typeof CrmDocumentSubjectSchema>): Promise<z.infer<typeof CrmDocumentIdentitySchema>> {
  const subject = CrmDocumentSubjectSchema.parse(raw);
  return withDocumentRoutes(assertCurrent, page, true, () => selectRecord(assertCurrent, page, subject));
}

async function selectRecord(assertCurrent: () => void, page: Page, subject: z.infer<typeof CrmDocumentSubjectSchema>) {
  const rows = await searchCrmOnboardingOfferRows(assertCurrent, page, subject.value);
  const exact: { row: (typeof rows)[number]; evidence: Evidence }[] = [];
  for (const row of rows) {
    if (/rescinded|cancelled|canceled|withdrawn/iu.test(row.processStage)) continue;
    assertCurrent();
    await page.goto(row.recordUrl, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
    const evidence = await readIdentity(assertCurrent, page, row.recordId);
    if (!matchesCrmDocumentSubject(subject, evidence.identity)) continue;
    const prior = exact[0]?.evidence;
    if (prior && (prior.firstName !== evidence.firstName || prior.lastName !== evidence.lastName
      || prior.identity.eid !== evidence.identity.eid)) throw new CrmSearchMiss("ambiguous");
    exact.push({ row, evidence });
  }
  if (exact.length === 0) throw new CrmSearchMiss("not-found");
  const selected = chooseLatestHireRecord(exact.map(value => value.row));
  const prior = exact.find(value => value.row.recordId === selected.recordId);
  if (prior === undefined) throw new Error("CRM selected document record has no identity evidence");
  assertCurrent();
  await page.goto(selected.recordUrl, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
  await confirmIdentity(assertCurrent, page, prior.evidence);
  return prior.evidence.identity;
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

async function findViewer(page: Page, assertRecord: () => void, signal: AbortSignal) {
  let frames = page.frames().filter(viewer);
  if (frames.length === 0) {
    try {
      await page.waitForEvent("framenavigated", { predicate: viewer, timeout: BOUND_MS, signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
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
  return withDocumentRoutes(assertCurrent, page, false, release => readSelected(assertCurrent, page, input, release));
}

async function readSelected(assertCurrent: () => void, page: Page, input: z.infer<typeof CrmIdocsReadInputSchema>, release: (proof: Evidence) => AbortSignal) {
  const recordUrl = new URL("/hr/ONB_ViewOnboarding", "https://act-crm.my.site.com");
  recordUrl.searchParams.set("id", input.recordId);
  assertCurrent();
  await page.goto(recordUrl.href, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
  const assertRecord = () => assertDocumentRecord(assertCurrent, page, input.recordId);
  const evidence = await readIdentity(assertCurrent, page, input.recordId);
  const { identity } = evidence;
  if (!sameCrmDocumentIdentity(identity, input) || !matchesCrmDocumentSubject(input.subject, identity)) throw identityIssue();
  assertRecord();
  const signal = release(evidence);
  const { frame, url, hash, count } = await findViewer(page, assertRecord, signal);
  const total = await documentCount(frame, url, count, assertRecord);
  const assertViewer = () => {
    signal.throwIfAborted();
    assertRecord();
    assertSoleViewer(page, frame, url);
  };
  await confirmIdentity(assertCurrent, page, evidence);
  assertViewer();
  if (total === 0) throw new CrmDownloadIssue("selection", "CRM iDocs record has no documents");
  const indices = crmDocumentIndices(total, input.docIndices);
  const documents = await downloadPdfs(page, { indices, hash, assertViewer, confirm: () => confirmIdentity(assertCurrent, page, evidence) });
  assertViewer();
  return CrmIdocsBytesSchema.parse({ identity, totalDocuments: total, documents });
}

async function downloadPdfs(page: Page, options: {
  indices: readonly number[]; hash: string; assertViewer: () => void; confirm: () => Promise<void>;
}) {
  const { indices, hash, assertViewer, confirm } = options;
  const documents = [];
  const names = new Set<string>();
  for (const index of indices) {
    assertViewer();
    const target = new URL(DOCUMENT_PATH, VIEWER_ORIGIN);
    target.searchParams.set("i", String(index));
    target.searchParams.set("h", hash);
    await confirm();
    assertViewer();
    const response = await page.context().request.get(target.href, { timeout: BOUND_MS, maxRedirects: 0 });
    let primary: { error: unknown } | undefined;
    try {
      assertViewer();
      const body = await readPdf(response, target);
      assertViewer();
      await confirm();
      assertViewer();
      const fileName = crmDocumentFileName(index, response.headers()["content-disposition"]), key = fileName.normalize("NFC").toLowerCase();
      if (names.has(key)) throw new CrmDownloadIssue("pdf", "CRM iDocs document filenames collide");
      names.add(key);
      documents.push({ index, fileName, bytes: new Uint8Array(body) });
    } catch (error) { primary = { error }; }
    try { await response.dispose(); }
    catch (error) { throw primary === undefined ? error : new AggregateError([primary.error, error], "CRM document response cleanup failed"); }
    if (primary !== undefined) throw primary.error;
  }
  return documents;
}
