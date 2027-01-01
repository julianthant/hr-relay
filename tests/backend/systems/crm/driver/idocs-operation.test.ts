// @vitest-environment jsdom
import { retainedIdentity } from "../../../../support/fixtures/crm-idocs.js";
import assert from "node:assert/strict";
import { CrmSessionLost } from "../../../../../src/models/systems/crm/documents.js";
import type { Frame } from "playwright";
import { it, vi } from "vitest";
import { createDeterministicCrmOnboardingDriver } from "../../../../../src/backend/systems/crm/driver/fake.js";
import { readIdocsTask } from "../../../../../src/backend/systems/crm/tasks/read-idocs.js";
import { CrmReadOnboardingDates } from "../../../../../src/models/systems/crm/read-onboarding-dates.js";
import { CrmReadOnboardingRecord } from "../../../../../src/models/systems/crm/read-onboarding-record.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { findCrmDocumentRecordOnPage, readCrmIdocsOnPage } from "../../../../../src/backend/systems/crm/driver/idocs-operation.js";
import { createCrmIdocsFixturePage } from "../../../../support/helpers/browser/crm-idocs-page.js";
import { createCrmHireFixturePage } from "../../../../support/helpers/browser/crm-hire-page.js";
const subject = { ...retainedIdentity, subject: { kind: "eid", value: "10000001" } } as const;

function searchFixture(drift = false, tie = false, allWrong = false) {
  return createCrmHireFixturePage((url, visit) => {
    if (url.pathname.endsWith("SearchOnboardings")) return { html: `<h1>Search Results</h1><table><tbody>
      ${[["wrong", "11/01/2026", "Campus Forms Pending"], ["older", tie ? "09/01/2026" : "08/01/2026", "Campus Forms Pending"],
        ["latest", "09/01/2026", "Campus Forms Pending"], ["dead", "10/01/2026", "Offer Rescinded"]].map(([id, date, stage]) =>
      `<tr><td><a href="/hr/ONB_ViewOnboarding?id=${id}">Fixture</a></td><td>${date}</td><td></td><td></td><td>${stage}</td></tr>`).join("")}</tbody></table>` };
    const wrong = allWrong || url.searchParams.get("id") === "wrong" || drift && visit > 1;
    return { html: `<table><tbody>
      <tr><th>Employee First Name</th><td>Test</td></tr><tr><th>Employee Last Name</th><td>Fixture</td></tr>
      <tr><th>UCPath Employee ID</th><td>${wrong ? "10000002" : "10000001"}</td></tr>
      <tr><th>UCSD Email Address</th><td>${wrong ? "other@example.test" : "fixture@example.test"}</td></tr>
      <tr><th>Personal Email Address</th><td></td></tr></tbody></table>` };
  });
}

it.each(["eid", "email"] as const)("chooses the latest exact %s record after excluding wrong-person and rescinded offers", async kind => {
  const f = searchFixture();
  const selected = await findCrmDocumentRecordOnPage(() => {}, f.page, { kind, value: kind === "eid" ? "10000001" : "fixture@example.test" });
  assert.equal(selected.recordId, "latest");
  assert.ok(f.navigations.at(-1)?.endsWith("id=latest")); assert.equal(f.navigations.some(url => url.endsWith("id=dead")), false);
});

it("refuses an ambiguous latest offer and identity changes when reopening the selected record", async () => {
  for (const f of [searchFixture(false, true), searchFixture(true)]) {
    await assert.rejects(findCrmDocumentRecordOnPage(() => {}, f.page, subject.subject));
  }
});

it("refuses fuzzy search results that contain no exact displayed identity", async () => {
  const f = searchFixture(false, false, true);
  await assert.rejects(findCrmDocumentRecordOnPage(() => {}, f.page, subject.subject), /no active exact-identity/u);
});

it("verifies displayed identity before fetching the mapped PDFs with the owned browser session", async () => {
  const f = await createCrmIdocsFixturePage();
  const result = await readCrmIdocsOnPage(() => {}, f.page, subject);
  assert.equal(f.navigations.length, 2); assert.ok(f.navigations.at(-1)?.endsWith("id=fixture-record"));
  assert.deepEqual(result.documents.map(doc => [doc.index, doc.fileName]), [[0, "Signed Offer Letter.pdf"], [2, "EE Data Gathering Form.pdf"]]);
  assert.deepEqual(result.identity, { recordId: "fixture-record", eid: "10000001", workEmail: "fixture@example.test", personalEmail: null });
  assert.deepEqual(f.requests.map(request => new URL(request.url).searchParams.get("i")), ["0", "2"]);
  assert.ok(f.requests.every(request => request.maxRedirects === 0 && request.disposed));
  assert.ok(result.documents.every(doc => new TextDecoder().decode(doc.bytes).startsWith("%PDF-")));
  for (const doc of result.documents) assert.match(new TextDecoder().decode(doc.bytes), /\(fixture document +\) Tj/u);
});

const email = { kind: "email", value: "FIXTURE@example.test" } as const;

it("accepts an exact email with a proved blank EID and the verified viewer count element", async () => {
  const f = await createCrmIdocsFixturePage({ eid: "", frameUrls: ["https://crickportal-ext.bfs.ucsd.edu/iDocsForSalesforce/Content/pdfjs/web/PDFjsViewer.aspx?h=fixture-token"] });
  const result = await readCrmIdocsOnPage(() => {}, f.page, { ...subject, subject: email, eid: null });
  assert.equal(result.identity.eid, null);
  assert.equal(result.documents.length, 2);
});

it.each([
  ["changed", "10000001", "10000002"],
  ["lost", "10000001", ""],
  ["newly displayed", null, "10000001"],
] as const)("reports a %s EID for the same email before viewer access or artifact writes", async (_change, expectedEid, eid) => {
  const f = await createCrmIdocsFixturePage({ eid });
  const frames = vi.spyOn(f.page, "frames");
  const driver = createDeterministicCrmOnboardingDriver({ record: CrmReadOnboardingRecord.example, dates: CrmReadOnboardingDates.example });
  const unexpected = (): never => { throw new Error("Unexpected CRM document task effect"); };
  const put = vi.fn(unexpected);
  const input = readIdocsTask.contract.input.parse({ records: [{ subject: email, identity: {
    recordId: subject.recordId, eid: expectedEid, workEmail: "fixture@example.test", personalEmail: null,
  } }] });
  await assert.rejects(readIdocsTask.impl.run({ input, ctx: {
    driver: { ...driver, readIdocs: request => readCrmIdocsOnPage(() => {}, f.page, request) },
    signal: new AbortController().signal,
    log: { debug() {}, info() {}, warn() {} },
    fail: taskFailer(readIdocsTask.contract),
    recordData() {},
    captureScreenshot: unexpected,
    artifacts: { put, open: unexpected },
  } }), { code: "CRM_DOCUMENT_DOWNLOAD_FAILED" });
  assert.deepEqual(f.navigations.slice(1), [f.page.url()]);
  assert.equal(frames.mock.calls.length, 0);
  assert.equal(f.requests.length, 0);
  assert.equal(put.mock.calls.length, 0);
});

it.each([
  ["wrong identity", { eid: "10000002" }],
  ["missing identity selector", { missingField: "UCPath Employee ID" }],
  ["missing viewer", { frameUrls: [] }],
  ["unknown layout", { frameUrls: ["https://crickportal-ext.bfs.ucsd.edu/iDocsForSalesforce/Content/pdfjs/web/PDFjsViewer.aspx?h=fixture-token&c=3"] }],
] as const)("refuses %s before any download", async (_label, options) => {
  const f = await createCrmIdocsFixturePage(options);
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject)); assert.equal(f.requests.length, 0);
});

it.each([{ body: "<html>Sign in</html>" }, { body: "not a PDF" }, { status: 403 }, { redirect: "https://other.example.test/file" }])("refuses failed or invalid PDF responses and disposes them: %j", async options => {
  const f = await createCrmIdocsFixturePage(options);
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject));
  assert.equal(f.requests.length, 1); assert.ok(f.requests.every(request => request.disposed));
});

it("refuses a partly out-of-range explicit selection before downloading its first member", async () => {
  const f = await createCrmIdocsFixturePage();
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, { ...subject, docIndices: [0, 9] })); assert.equal(f.requests.length, 0);
});

it("refuses the batch and disposes the response when the viewer navigates during the final response", async () => {
  const f = await createCrmIdocsFixturePage();
  let viewerUrl = "https://crickportal-ext.bfs.ucsd.edu/iDocsForSalesforce/Content/pdfjs/web/PDFjsViewer.aspx?h=fixture-token&c=9";
  const frame = { isDetached: () => false, url: () => viewerUrl } as unknown as Frame;
  const { request } = f.page.context();
  Object.assign(f.page, { frames: () => [frame], context: () => ({ request: { async get(url: string, config: { timeout: number; maxRedirects: number }) {
    const response = await request.get(url, config);
    if (f.requests.length < 2) return response;
    return { ...response, async body() {
      viewerUrl = viewerUrl.replace("fixture-token", "other-token");
      return response.body();
    } };
  } } }) });
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject), /CRM iDocs viewer changed/u);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(request => request.disposed));
});

it("refuses an explicit zero in the verified viewer URL without fetching a PDF", async () => {
  const f = await createCrmIdocsFixturePage({ frameUrls: ["https://crickportal-ext.bfs.ucsd.edu/iDocsForSalesforce/Content/pdfjs/web/PDFjsViewer.aspx?h=fixture-token&c=0"] });
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject), /record has no documents/u);
  assert.deepEqual(f.requests, []);
});

it.each([
  ["partial response", { status: 206 }, 1],
  ["truncated second file", { secondBody: "%PDF-1.7 incomplete" }, 2],
] as const)("rejects a %s and disposes every response", async (_reason, options, requests) => {
  const f = await createCrmIdocsFixturePage(options);
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject), /PDF/u);
  assert.equal(f.requests.length, requests);
  assert.ok(f.requests.every(request => request.disposed));
});

it("distinguishes an expired document session from a failed file", async () => {
  const f = await createCrmIdocsFixturePage({ status: 401 });
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject), CrmSessionLost);
  assert.ok(f.requests[0]?.disposed);
});

it.each(["replaced", "detached", "duplicate", "identity"] as const)("refuses a %s viewer binding during the request even at the same URL", async change => {
  const f = await createCrmIdocsFixturePage();
  const [original] = f.page.frames();
  assert.ok(original);
  const { request } = f.page.context();
  const alternate = createCrmHireFixturePage(() => ({ html: `<table><tbody>
      <tr><th>Employee First Name</th><td>Test</td></tr><tr><th>Employee Last Name</th><td>Fixture</td></tr>
      <tr><th>UCPath Employee ID</th><td>10000001</td></tr>
    <tr><th>UCSD Email Address</th><td>changed@example.test</td></tr><tr><th>Personal Email Address</th><td></td></tr></tbody></table>` }));
  await alternate.page.goto(f.page.url());
  Object.assign(f.page, { context: () => ({ request: { async get(url: string) {
    const response = await request.get(url, { maxRedirects: 0 });
    if (change === "identity") Object.assign(f.page, { locator: alternate.page.locator.bind(alternate.page) });
    if (change === "detached") Object.assign(original, { isDetached: () => true });
    if (change === "duplicate") Object.assign(f.page, { frames: () => [original, original] });
    if (change === "replaced") Object.assign(f.page, { frames: () => [{ ...original }] });
    return response;
  } } }) });
  await assert.rejects(readCrmIdocsOnPage(() => {}, f.page, subject), /viewer changed|identity mismatch/u);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0]?.disposed);
});

it.each(["name", "ID"])("refuses a shared email with conflicting displayed %s evidence across active offers", async conflict => {
  const f = createCrmHireFixturePage(url => {
    if (url.pathname.endsWith("SearchOnboardings")) return { html: `<h1>Search Results</h1><table><tbody>
      <tr><td><a href="/hr/ONB_ViewOnboarding?id=a">Fixture</a></td><td>08/01/2026</td><td></td><td></td><td>Pending</td></tr>
      <tr><td><a href="/hr/ONB_ViewOnboarding?id=b">Fixture</a></td><td>09/01/2026</td><td></td><td></td><td>Pending</td></tr></tbody></table>` };
    const latest = url.searchParams.get("id") === "b";
    return { html: `<table><tbody>
      <tr><th>Employee First Name</th><td>${latest && conflict === "name" ? "Other" : "Test"}</td></tr>
      <tr><th>Employee Last Name</th><td>Fixture</td></tr>
      <tr><th>UCPath Employee ID</th><td>${latest && conflict === "ID" ? "10000002" : "10000001"}</td></tr>
      <tr><th>UCSD Email Address</th><td>fixture@example.test</td></tr>
      <tr><th>Personal Email Address</th><td></td></tr></tbody></table>` };
  });
  await assert.rejects(findCrmDocumentRecordOnPage(() => {}, f.page, email), /ambiguous/u);
  assert.equal(f.navigations.length, 3);
});
