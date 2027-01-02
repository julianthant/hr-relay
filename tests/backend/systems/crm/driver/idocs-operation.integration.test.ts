import { changedEmails, retainedIdentity, unsupportedIdentityRows } from "../../../../support/fixtures/crm-idocs.js";
import { createCrmOnboardingDriver } from "../../../../../src/backend/systems/crm/driver/interpreter.js";
import { readIdocsTask } from "../../../../../src/backend/systems/crm/tasks/read-idocs.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { crmPdf } from "../../../../support/fixtures/crm-pdf.js";
import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { it, vi } from "vitest";
import { CrmDownloadIssue, CrmSessionLost } from "../../../../../src/models/systems/crm/documents.js";
import { findCrmDocumentRecordOnPage, readCrmIdocsOnPage } from "../../../../../src/backend/systems/crm/driver/idocs-operation.js";

const recordUrl = "https://act-crm.my.site.com/hr/ONB_ViewOnboarding?id=fixture-record";
const viewerRoot = "https://crickportal-ext.bfs.ucsd.edu/iDocsForSalesforce";
const viewerUrl = `${viewerRoot}/Content/pdfjs/web/PDFjsViewer.aspx?h=fixture-token`;
const documentUrl = `${viewerRoot}/iDocsForSalesforceDocumentServer?i=0&h=fixture-token`;

function interceptPdf(page: Page) {
  const pdf = crmPdf("fixture document");
  const dispose = vi.fn(async () => undefined);
  const unexpected = (): never => { throw new Error("Unexpected iDocs fixture response method"); };
  const download = vi.spyOn(page.context().request, "get").mockImplementation(async target => {
    assert.equal(target, documentUrl);
    return {
      ok: () => true, url: () => documentUrl, body: async () => pdf, dispose,
      headers: () => ({ "content-type": "application/pdf" }), headersArray: unexpected,
      status: () => 200, statusText: unexpected, text: unexpected, json: unexpected,
      securityDetails: unexpected, serverAddr: unexpected, timing: unexpected, [Symbol.asyncDispose]: dispose,
    };
  });
  return { pdf, dispose, download };
}

it.each([
  ["a counter that has not mounted", ""],
  ["a counter showing its loading value", '<span id="numDocs">of 0</span>'],
])("reads iDocs after %s becomes ready", async (_state, initialCounter) => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", async route => {
      if (route.request().url() === recordUrl) {
        await route.fulfill({ contentType: "text/html", body: `<!doctype html><table><tbody>
          <tr><th>Employee First Name</th><td>Test</td></tr>
          <tr><th>Employee Last Name</th><td>Fixture</td></tr>
          <tr><th>UCPath Employee ID</th><td>10000001</td></tr>
          <tr><th>UCSD Email Address</th><td>fixture@example.test</td></tr>
          <tr><th>Personal Email Address</th><td></td></tr>
          </tbody></table><iframe src="${viewerUrl}"></iframe>` });
      } else if (route.request().url() === viewerUrl) {
        await route.fulfill({ contentType: "text/html", body: `<!doctype html><div id="counter">${initialCounter}</div>
          <script>setTimeout(() => document.getElementById("counter").innerHTML = '<span id="numDocs">of 9</span>', 750);</script>` });
      } else {
        await route.abort();
      }
    });
    const { pdf, dispose, download } = interceptPdf(page);
    const result = await readCrmIdocsOnPage(() => undefined, page, {
      ...retainedIdentity, subject: { kind: "eid", value: "10000001" }, docIndices: [0],
    });
    assert.equal(result.totalDocuments, 9);
    assert.deepEqual(result.documents.map(doc => [doc.index, doc.fileName, Buffer.from(doc.bytes)]), [[0, "Signed Offer Letter.pdf", pdf]]);
    assert.deepEqual(download.mock.calls, [[documentUrl, { timeout: 30_000, maxRedirects: 0 }]]);
    assert.equal(dispose.mock.calls.length, 1);
  } finally {
    await browser.close();
  }
});

const email = { kind: "email", value: "fixture@example.test" } as const;
const request = { ...retainedIdentity, subject: email, docIndices: [0] };
const eidRow = '<tr><th>UCPath Employee ID</th><td id="eid">10000001</td></tr>';
const firstRow = "<tr><th>Employee First Name</th><td>Test</td></tr>";

async function withRecord(rows: string, run: (fixture: Awaited<ReturnType<typeof routedRecord>>) => Promise<void>) {
  const browser = await chromium.launch({ headless: true });
  try {
    await run(await routedRecord(await browser.newPage(), rows));
  } finally {
    await browser.close();
  }
}

async function routedRecord(page: Page, rows: string) {
  const counts = { records: 0, viewers: 0, documents: 0 };
  const pdf = interceptPdf(page);
  const contacted = Promise.withResolvers<void>();
  await page.route("**/*", async route => {
    const url = route.request().url();
    if (new URL(url).pathname === "/hr/ONB_SearchOnboardings") {
      await route.fulfill({ contentType: "text/html", body: `<h1>Search Results</h1><table><tbody>
        <tr><td><a href="${recordUrl}">Fixture</a></td><td>09/01/2026</td><td></td><td></td><td>Pending</td></tr></tbody></table>` });
    } else if (url === recordUrl) {
      counts.records++;
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><table><tbody>${rows}
        <tr><th>Employee Last Name</th><td>Fixture</td></tr>
        <tr><th>UCSD Email Address</th><td>fixture@example.test</td></tr>
        <tr><th>Personal Email Address</th><td></td></tr></tbody></table>
        <iframe src="${viewerUrl}"></iframe><img src="${documentUrl}">` });
    } else if (url === viewerUrl) {
      counts.viewers++;
      contacted.resolve();
      await route.fulfill({ contentType: "text/html", body: '<span id="numDocs">of 0</span>' });
    } else if (url === documentUrl) {
      counts.documents++;
      contacted.resolve();
      await route.abort();
    } else await route.abort();
  });
  return { page, counts, contacted: contacted.promise, ...pdf };
}

function identityIssue(error: unknown) {
  return error instanceof CrmDownloadIssue && error.problem === "identity";
}

it.each([
  ["changed ID", firstRow + eidRow.replace("10000001", "10000002")],
  ["missing ID", firstRow],
  ["lost ID", firstRow + eidRow.replace("10000001", "")],
  ["hidden ID", firstRow + eidRow.replace("<td", "<td hidden")],
  ["duplicate ID", firstRow + eidRow + eidRow],
  ["missing name", eidRow],
  ["duplicate name", firstRow + firstRow + eidRow],
  ["blank name", firstRow.replace("Test", "") + eidRow],
])("blocks automatic requests on %s and removes only its own handler", async (_reason, rows) => {
  await withRecord(rows, async ({ page, counts, download, contacted }) => {
    await assert.rejects(Promise.race([readCrmIdocsOnPage(() => {}, page, request), contacted]), identityIssue);
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);
    await page.goto(recordUrl);
    assert.deepEqual(counts, { records: 2, viewers: 1, documents: 1 });
  });
});

it.each(["10000001", ""])("keeps lookup offline from iDocs and releases one verified viewer for ID '%s'", async eid => {
  await withRecord(firstRow + eidRow.replace("10000001", eid), async ({ page, counts, download, dispose }) => {
    const selected = await findCrmDocumentRecordOnPage(() => {}, page, email);
    assert.equal(selected.eid, eid || null);
    assert.deepEqual(counts, { records: 2, viewers: 0, documents: 0 });
    const ready = page.waitForEvent("framenavigated", frame => frame.url() === viewerUrl);
    const read = readCrmIdocsOnPage(() => {}, page, { ...request, ...selected });
    await (await ready).locator("#numDocs").evaluate(node => { node.textContent = "of 9"; });
    assert.equal((await read).documents.length, 1);
    assert.deepEqual(counts, { records: 3, viewers: 1, documents: 0 });
    assert.equal(download.mock.calls.length, 1);
    assert.equal(dispose.mock.calls.length, 1);
  });
});

it("refuses identity drift while the viewer counter is pending before any explicit PDF request", async () => {
  await withRecord(firstRow + eidRow, async ({ page, counts, download }) => {
    const ready = page.waitForEvent("framenavigated", frame => frame.url() === viewerUrl);
    const read = assert.rejects(readCrmIdocsOnPage(() => {}, page, request), identityIssue);
    const frame = await ready;
    await frame.locator("#numDocs").waitFor();
    await page.locator("#eid").evaluate(node => { node.textContent = "10000002"; });
    await frame.locator("#numDocs").evaluate(node => { node.textContent = "of 9"; });
    await read;
    assert.equal(download.mock.calls.length, 0);
    assert.deepEqual(counts, { records: 1, viewers: 1, documents: 0 });
  });
});

it("refuses duplicate candidate names without contacting iDocs during lookup", async () => {
  await withRecord(firstRow + firstRow + eidRow, async ({ page, counts, download }) => {
    await assert.rejects(findCrmDocumentRecordOnPage(() => {}, page, email), identityIssue);
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);
  });
});

it("checks the displayed name again after disposal before requesting the next PDF", async () => {
  await withRecord(firstRow + eidRow, async ({ page, download, dispose }) => {
    dispose.mockImplementationOnce(async () => {
      await page.getByText("Test", { exact: true }).evaluate(node => { node.textContent = "Changed"; });
      return undefined;
    });
    const ready = page.waitForEvent("framenavigated", frame => frame.url() === viewerUrl);
    const read = assert.rejects(readCrmIdocsOnPage(() => {}, page, { ...request, docIndices: [0, 2] }), identityIssue);
    await (await ready).locator("#numDocs").evaluate(node => { node.textContent = "of 9"; });
    await read;
    assert.equal(download.mock.calls.length, 1);
    assert.equal(dispose.mock.calls.length, 1);
  });
});

function documentTask(page: Page, assertCurrent = (): void => {}) {
  const unexpected = (): never => { throw new Error("Unexpected CRM document task effect"); };
  const put = vi.fn(unexpected);
  const driver = createCrmOnboardingDriver(assertCurrent, page);
  const ctx = {
    driver, signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
    fail: taskFailer(readIdocsTask.contract), recordData() {}, captureScreenshot: unexpected, artifacts: { put, open: unexpected },
  };
  return { ctx, put };
}

it.each(changedEmails)("blocks changed %s email before viewer, PDF or artifact access for the same EID", async (_field, change) => {
  await withRecord(firstRow + eidRow, async ({ page, counts, contacted, download }) => {
    const { ctx, put } = documentTask(page);
    const input = readIdocsTask.contract.input.parse({ records: [{
      subject: { kind: "eid", value: retainedIdentity.eid }, identity: { ...retainedIdentity, ...change },
    }] });
    await assert.rejects(Promise.race([readIdocsTask.impl.run({ input, ctx }), contacted]), { code: "CRM_DOCUMENT_DOWNLOAD_FAILED" });
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);
    assert.equal(put.mock.calls.length, 0);
  });
});

it.each(unsupportedIdentityRows)("refuses %s as displayed identity before any document effect", async (_reason, cells, eid) => {
  await withRecord(firstRow + `<tr>${cells}</tr>`, async ({ page, counts, contacted, download }) => {
    const { ctx, put } = documentTask(page);
    const input = readIdocsTask.contract.input.parse({ records: [{ subject: email, identity: { ...retainedIdentity, eid } }] });
    await assert.rejects(Promise.race([readIdocsTask.impl.run({ input, ctx }), contacted]), { code: "CRM_DOCUMENT_DOWNLOAD_FAILED" });
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);
    assert.equal(put.mock.calls.length, 0);
  });
});

it.each(["lease loss", "page clearing failure"])("keeps iDocs blocked and stops the batch after %s", async failure => {
  await withRecord(firstRow + eidRow.replace("10000001", "10000002"), async ({ page, counts, download }) => {
    const fault = new Error(failure);
    const clear = vi.spyOn(page, "setContent");
    if (failure === "page clearing failure") clear.mockRejectedValueOnce(fault);
    const { ctx, put } = documentTask(page, () => {
      if (failure === "lease loss" && counts.records > 0) throw fault;
    });
    const read = vi.fn(ctx.driver.readIdocs);
    const input = readIdocsTask.contract.input.parse({ records: [
      { subject: email, identity: retainedIdentity },
      { subject: email, identity: { ...retainedIdentity, recordId: "next-record" } },
    ] });
    await assert.rejects(readIdocsTask.impl.run({ input, ctx: { ...ctx, driver: { ...ctx.driver, readIdocs: read } } }),
      { code: "CRM_DOCUMENT_DOWNLOAD_FAILED" });
    assert.equal(read.mock.calls.length, 1);
    const result = read.mock.settledResults[0];
    assert.ok(result?.type === "rejected" && result.value instanceof CrmSessionLost);
    const cause = result.value.cause;
    assert.ok(cause instanceof AggregateError);
    assert.equal(cause.errors[1] === fault, true);
    if (failure === "page clearing failure") assert.ok(identityIssue(cause.errors[0]));
    else assert.equal(cause.errors[0] === fault, true);
    assert.equal(clear.mock.calls.length, failure === "lease loss" ? 0 : 1);
    await page.evaluate(async urls => {
      await Promise.allSettled(urls.map(url => fetch(url, { mode: "no-cors" })));
    }, [viewerUrl, documentUrl]);
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);
    assert.equal(put.mock.calls.length, 0);
  });
});

async function probeBlockedRequests(page: Page) {
  const statuses = await page.evaluate(async urls => {
    const results = await Promise.allSettled(urls.map(url => fetch(url, { mode: "no-cors" })));
    return results.map(result => result.status);
  }, [viewerUrl, documentUrl]);
  assert.deepEqual(statuses, ["rejected", "rejected"]);
}

async function readyVerifiedViewer(page: Page) {
  const frame = await page.waitForEvent("framenavigated", candidate => candidate.url() === viewerUrl);
  await frame.locator("#numDocs").evaluate(node => { node.textContent = "of 9"; });
}

it.each(["lease loss", "unroute failure"])("recovers one verified viewer after cleanup fails and route reset encounters %s", async failure => {
  await withRecord(firstRow + eidRow, async ({ page, counts, download, dispose }) => {
    vi.spyOn(page, "setContent").mockRejectedValueOnce(new Error("page clearing failed"));
    await assert.rejects(readCrmIdocsOnPage(() => {}, page, { ...request, eid: "10000002" }), CrmSessionLost);
    await probeBlockedRequests(page);

    const fault = new Error(failure);
    const install = vi.spyOn(page, "route");
    const unroute = page.unroute.bind(page);
    if (failure === "unroute failure") {
      vi.spyOn(page, "unroute").mockImplementationOnce(async (pattern, handler) => {
        await unroute(pattern, handler);
        await probeBlockedRequests(page);
        throw fault;
      });
    }
    const assertLease = () => {
      if (failure === "lease loss" && install.mock.calls.length > 0) throw fault;
    };
    await assert.rejects(readCrmIdocsOnPage(assertLease, page, request),
      error => error instanceof CrmSessionLost && error.cause === fault);
    await probeBlockedRequests(page);
    assert.deepEqual(counts, { records: 1, viewers: 0, documents: 0 });
    assert.equal(download.mock.calls.length, 0);

    const ready = readyVerifiedViewer(page);
    const failed = page.waitForEvent("requestfailed", attempt => attempt.url() === viewerUrl);
    const read = readCrmIdocsOnPage(() => {}, page, request);
    const [result] = await Promise.race([
      Promise.all([read, ready]),
      failed.then(() => { throw new Error("Verified viewer was blocked"); }),
    ]);
    assert.equal(result.documents.length, 1);
    assert.deepEqual(counts, { records: 2, viewers: 1, documents: 0 });
    assert.equal(download.mock.calls.length, 1);
    assert.equal(dispose.mock.calls.length, 1);
  });
});
