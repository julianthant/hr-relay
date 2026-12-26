import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { chromium, type Page } from "playwright";
import { describe, it, vi } from "vitest";
import { ucpathTerminationVerdict } from "../../../../../src/backend/systems/ucpath/termination-verdict.js";
import { readInProgressSubjectOnPage, ucpathSmartHrOperations } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-operation.js";
import { UCPATH_SMART_HR_DELETE_SELECTED_BUTTON } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import type { UcpathPendingSweepTarget, UcpathTransactionRow } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { EidSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { clickWithMutationCapability } from "../../../../../src/backend/systems/browser-shared/mutation-click.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { createDeterministicUcpathDriverRow } from "../../../../support/helpers/ucpath-pending-row-fixtures.js";

const EID = EidSchema.parse("10203262");
const OBSERVED_AT = IsoInstantSchema.parse("2026-08-28T19:00:00.000Z");
const { transactionRow } = createDeterministicUcpathDriverRow(EID);

function sweepTarget(
  eligible: readonly UcpathTransactionRow[],
  protectedRows: readonly UcpathTransactionRow[] = [],
): UcpathPendingSweepTarget {
  return {
    emplId: EID,
    expectedName: "Deterministic Person",
    filing: { emplRecord: "0", positionNumber: "40012345", effectiveDate: "06/20/2026", initiatorComments: "Synthetic request" },
    observedSet: {
      kind: "ucpath-pending-termination-set",
      emplId: EID,
      eligible: [...eligible],
      protected: [...protectedRows],
      observedAt: OBSERVED_AT,
      source: "ss-smart-hr-detail-read",
    },
  };
}

describe("Transactions in Progress subject", () => {
  it("reads the staged subject through named row controls and refuses conflicting names", async () => {
    const page = (rows: readonly Readonly<{ eid: string; name: string }>[]): Page => ({
      locator: () => ({
        all: async () => rows.map((row) => ({
          locator: (selector: string) => ({
            count: async () => 1,
            innerText: async () => selector.includes("EMPLID") ? row.eid : row.name,
          }),
        })),
      }),
    }) as unknown as Page;

    assert.equal(
      await readInProgressSubjectOnPage(() => undefined, page([
        { eid: EID, name: "Person, Deterministic" },
        { eid: EID, name: "Deterministic Person" },
      ]), EID),
      "Person, Deterministic",
    );
    await assert.rejects(
      readInProgressSubjectOnPage(() => undefined, page([
        { eid: EID, name: "Person, Deterministic" },
        { eid: EID, name: "Somebody Else" },
      ]), EID),
      /2 distinct names/u,
    );
  });
});

function jobTemplate(row: UcpathTransactionRow, detail: string) {
  return `<template id="job">
      ${detail.endsWith("blocked") ? '<div role="dialog">Access denied</div>' : ""}
      ${detail === "malformed" ? "Employee Record: invalid" : ""}
      <span id="UC_SS_TRANSACT_UC_TRANSACT_ID">${detail === "different receipt" ? "T009999999" : row.transactionId}</span>
      Employee ID: ${row.emplId} Employee Record: ${detail === "foreign" ? "1" : "0"} (Fixture)
      Effective Date: ${row.startDate}
      ${detail === "missing" ? "" : "40012345 Position Number"}
      ${detail === "ambiguous" ? "Employee Record: 1 (Fixture)" : ""}
      <textarea id="HR_TBH_WRK_DESCRLONG_NOTES">${detail === "comments" ? "Other" : "Synthetic request"}</textarea>
      <textarea id="UC_SS_TRANSACT_COMMENTS">Synthetic request</textarea>
    </template>`;
}

async function routeSweepFixture(page: Page, foreignChecked: boolean, detail = "exact"): Promise<void> {
  const row = transactionRow(detail === "blocked" ? { approvalStatus: "Approved" } : {});
  const result = `
    <p>1-1 of 1</p>
    <table><tr id="trPTS_CFG_CL_STD_RSL0">
      <td id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$0">${row.transactionId}</td>
      <td id="PTS_CFG_CL_RSLT_NUI_SRCH3$14$$0">${row.emplId}</td>
      <td id="PTS_CFG_CL_RSLT_NUI_SRCH2$13$$0">${row.displayedName}</td>
      <td><button id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$0" onclick="show('detail')">Details</button></td>
    </tr></table>`;
  const search = `
    <input id="UC_SS_TBH_DVW_UC_TRANSACT_ID">
    <input id="UC_SS_TBH_DVW_ACTION" value="HIR">
    <input id="UC_SS_TBH_DVW_APPR_STATUS" value="${detail === "filtered empty" ? "Approved" : ""}">
    <input id="UC_SS_TBH_DVW_BUSINESS_UNIT">
    <input id="UC_SS_TBH_DVW_NAME">
    <label><input type="checkbox">Case Sensitive</label>
    <button onclick="document.getElementById('UC_SS_TBH_DVW_ACTION').value = '${detail === "filtered rows" ? "HIR" : ""}'">Clear</button>
    <input id="UC_SS_TBH_DVW_EMPLID" oninput="if ('${detail}' === 'wrong employee') this.value = '10800000'">
    <select id="UC_SS_TBH_DVW_EMPLID$op"><option value="2">${detail === "wrong operator" ? "Begins With" : "Equals"}</option></select>
    <button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN" onclick="window.searches = 1; show('result')">Search</button>
    <button onclick="window.submits = 1">Save and Submit</button>
    <template id="result">${detail === "filtered empty" ? "No matching values were found" : result}</template>
    <template id="detail">
      <span id="UC_SS_TRANSACT_UC_TRANSACT_ID">${row.transactionId}</span>
      <span id="UC_SS_TRANSACT_APPR_STATUS">${row.approvalStatus}</span>
      <span id="UC_SS_TRANSACT_DTTM_CREATED">06/10/26 9:12:34.123456AM</span>
      <span id="NAME$span$0"><button id="NAME$0" onclick="advance('${detail === "chooser" ? "chooser" : "job"}')">${row.displayedName}</button></span>
      <span id="UC_SS_TBH_VW_ACTION$0">${detail === "hire first" ? "HIR" : row.action}</span>
      ${["hire first", "old first", "undated second", "termination first"].includes(detail) ? `
        <a id="NAME$1">${row.displayedName}</a>
        <span id="UC_SS_TBH_VW_ACTION$1">${detail === "hire first" ? "TER" : "HIR"}</span>
        ${detail === "undated second" ? "" : `<span id="UC_SS_TBH_VW_START_DT$1">${row.startDate}</span>`}` : ""}
      <span id="UC_SS_TBH_VW_START_DT$0">${["undated second", "old first"].includes(detail) ? "01/01/2025" : row.startDate}</span>
      <button id="#ICList" onclick="show('result'); if ('${detail}' === 'return filter') document.getElementById('UC_SS_TBH_DVW_ACTION').value = 'HIR'">Return to list</button>
    </template>
    <template id="chooser">
      <select aria-label="Employment Record Number"><option>0</option></select>
      <button onclick="advance('job')">Continue</button>
    </template>
    ${jobTemplate(row, detail)}
    <div id="surface"></div>
    <script>function advance(id) {
      document.getElementById('surface').insertAdjacentHTML('beforeend', '<div id="WAIT_win0">Processing</div>');
      requestAnimationFrame(() => requestAnimationFrame(() => show(id)));
    }
    function show(id) {
      document.getElementById('surface').replaceChildren(document.getElementById(id).content.cloneNode(true));
    }</script>`;
  const wizardRow = (index: number, eid: string, checked: boolean) => `
    <tr id="trHR_TBH_EULST_VW$0_row${index}"><td>
      <input type="checkbox" id="SELECT$${index}" ${checked ? "checked" : ""}>
      <span id="EMPLID$${index}">${eid}</span>
      <a id="NAME$${index}">${index === 0 ? row.displayedName : "Other Test Person"}</a>
      <span id="ACTION$${index}">Terminatn</span>
      <span id="TBH_TMPL_TXN_TYP$${index}">Termination</span>
      <span id="EFFDT$${index}">${row.startDate}</span>
      <span id="COUNTRY$${index}">USA</span>
    </td></tr>`;
  const wizard = `
    <input id="HR_TBH_WRK_TBH_TMPL_ID">
    <table>${wizardRow(0, row.emplId, false)}${wizardRow(1, "10800000", foreignChecked)}</table>
    <button id="HR_TBH_WRK_DELETE_BTN" onclick="document.getElementById('ALERTMSG').textContent = 'Synthetic delete clicked'">Delete Selected</button>
    <p id="ALERTMSG"></p>`;
  await page.route("**/*", route => route.fulfill({
    contentType: "text/html",
    body: new URL(route.request().url()).pathname.includes("UC_SS_TBH.GBL") ? search : wizard,
  }));
}

function expiringCapability(budgetMs: number) {
  const expires = performance.now() + budgetMs;
  return mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => expires - performance.now());
}

it.each(["filtered empty", "filtered rows", "return filter", "wrong operator", "wrong employee"])("refuses %s without submitting", async detail => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await routeSweepFixture(page, false, detail);
    const scan = await ucpathSmartHrOperations.scanTerminationTransactions(() => undefined, page, { emplId: EID }, OBSERVED_AT);
    assert.equal(scan.state, "unreadable");
    assert.equal(await page.evaluate(() => Reflect.has(window, "submits")), false);
    assert.equal(await page.evaluate(() => Reflect.has(window, "searches")), detail === "return filter");
  } finally {
    await browser.close();
  }
});

it.each(["exact", "chooser", "blocked", "malformed", "old first", "undated second", "hire first", "termination first", "missing", "foreign", "ambiguous", "position", "comments", "different receipt"])(
  "binds the employee drill-in to the exact receipt with %s detail", async detail => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await routeSweepFixture(page, false, detail);
      const scan = await ucpathSmartHrOperations.scanTerminationTransactions(() => undefined, page, { emplId: EID, effectiveDate: transactionRow().startDate }, OBSERVED_AT);
      if (["blocked", "malformed", "old first", "undated second", "hire first", "termination first", "missing", "ambiguous", "different receipt"].includes(detail)) {
        assert.equal(scan.state, "unreadable");
      } else {
        assert.ok(scan.state === "read");
        assert.equal(scan.employmentRecords?.length, 1);
        assert.equal(scan.employmentRecords?.[0]?.transactionId, transactionRow().transactionId);
      }
      const verdict = ucpathTerminationVerdict({
        emplId: EID, expectedName: "Deterministic Person", emplRecord: "0", positionNumber: detail === "position" ? "40012346" : "40012345",
        effectiveDate: transactionRow().startDate, initiatorComments: "Synthetic request", template: "UC_VOL_TERM",
        lastDateWorked: "06/10/2026", reasonCode: "Resign - No Reason Given",
      }, scan);
      assert.equal(verdict.state, ["exact", "chooser"].includes(detail) ? "present" : "unknown");
      assert.equal(await page.locator("#HR_TBH_WRK_DELETE_BTN").count(), 0);
    } finally {
      await browser.close();
    }
  },
);

it("keeps the pending review reason when the job cannot be opened", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await routeSweepFixture(page, false, "pending blocked");
    const query = { emplId: EID, effectiveDate: transactionRow().startDate };
    const result = await ucpathSmartHrOperations.scanTerminationTransactions(() => undefined, page, query, OBSERVED_AT);
    assert.ok(result.state === "unreadable");
    assert.equal(result.reason, "PENDING_TERMINATIONS");
    assert.equal(await page.evaluate(() => Reflect.has(window, "submits")), false);
  } finally {
    await browser.close();
  }
});

it("skips a blocked historical job during a typed recheck but refuses it on the requested date", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await routeSweepFixture(page, false, "blocked");
    const query = { emplId: EID, transactionId: "T009000002" };
    const scan = (effectiveDate: string) => ucpathSmartHrOperations.scanTerminationTransactions(() => undefined, page, { ...query, effectiveDate }, OBSERVED_AT);
    const previous = await scan("06/20/2026");
    assert.ok(previous.state === "read");
    assert.deepEqual(previous.rows, []);
    assert.equal((await scan(transactionRow().startDate)).state, "unreadable");
  } finally {
    await browser.close();
  }
});

describe("browser dispatch of a fenced click", () => {
  it("refuses a real click queued before expiry and delivered afterwards", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`<button onclick="this.textContent = 'clicked'">ready</button>`);
      const button = await page.getByRole("button").elementHandle();
      const original = button.click.bind(button);
      let queued = 0;
      vi.spyOn(button, "click").mockImplementation(options => {
        const action = original(options);
        queued++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
        return action;
      });
      const result = await Promise.allSettled([clickWithMutationCapability(expiringCapability(500), button)]);
      assert.equal(queued, 1);
      assert.equal(await button.textContent(), "ready");
      assert.equal(result[0].status, "rejected");
    } finally { await browser.close(); }
  });

  it("refuses the click when pointerdown stalls the renderer past expiry", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent("<button>ready</button>");
      const button = page.getByRole("button");
      await button.evaluate(element => {
        element.addEventListener("pointerdown", () => {
          element.textContent = "pressed";
          const resume = performance.now() + 700;
          while (performance.now() < resume) continue;
        });
        element.addEventListener("click", () => { element.textContent = "clicked"; });
      });
      await assert.rejects(clickWithMutationCapability(expiringCapability(400), button), /probe deadline/u);
      assert.equal(await button.textContent(), "pressed");
    } finally { await browser.close(); }
  });

  it("preserves the navigation wait and receipt read after timely dispatch", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      let requests = 0;
      await page.route("https://fixture.invalid/**", async route => {
        if (route.request().url().endsWith("/receipt")) {
          requests++;
          await delay(900);
          await route.fulfill({ contentType: "text/html", body: "<output>saved</output>" });
        } else {
          await route.fulfill({ contentType: "text/html", body: '<a href="/receipt">Save</a>' });
        }
      });
      await page.goto("https://fixture.invalid/start");
      await clickWithMutationCapability(expiringCapability(600), page.getByRole("link"), 4000);
      assert.equal(requests, 1);
      assert.equal(new URL(page.url()).pathname, "/receipt");
      assert.equal(await page.locator("output").textContent(), "saved");
    } finally { await browser.close(); }
  });

  for (const source of ["explicit", "page", "context"] as const) {
    it(`charges attachment and actionability to one ${source} timeout`, async () => {
      const browser = await chromium.launch({ headless: true });
      try {
        const context = await browser.newContext();
        context.setDefaultTimeout(source === "context" ? 1200 : 5000);
        const page = await context.newPage();
        if (source === "page") page.setDefaultTimeout(1200);
        await page.setContent("<main></main>");
        await page.evaluate(() => {
          const button = document.createElement("button");
          button.disabled = true;
          button.textContent = "Save";
          button.onclick = () => { button.textContent = "clicked"; };
          setTimeout(() => document.body.append(button), 650);
          setTimeout(() => { button.disabled = false; }, 1400);
        });
        const action = clickWithMutationCapability(expiringCapability(5000), page.getByRole("button"),
          source === "explicit" ? 1200 : undefined);
        await assert.rejects(action, /[Tt]imeout/u);
        await page.waitForFunction(() => document.querySelector("button")?.disabled === false, undefined, { timeout: 3000 });
        assert.equal(await page.getByRole("button").textContent(), "Save");
      } finally { await browser.close(); }
    });
  }

  it("charges a timely click's navigation to the action window that began before attachment", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      let requests = 0;
      let responseReleased = false;
      await page.route("https://fixture.invalid/receipt", async route => {
        requests++;
        await delay(950);
        responseReleased = true;
        await route.fulfill({ contentType: "text/html", body: "<output>saved</output>" });
      });
      await page.setContent("<main></main>");
      await page.evaluate(() => {
        const link = document.createElement("a");
        link.href = "https://fixture.invalid/receipt";
        link.textContent = "Save";
        setTimeout(() => document.body.append(link), 600);
      });
      const link = page.getByRole("link");
      const acquire = link.elementHandle.bind(link);
      let responseReleasedAtCancellation: boolean | undefined;
      vi.spyOn(link, "elementHandle").mockImplementation(async options => {
        const handle = await acquire(options);
        const click = handle.click.bind(handle);
        vi.spyOn(handle, "click").mockImplementation(input => {
          assert.ok(input?.signal);
          input.signal.addEventListener("abort", () => { responseReleasedAtCancellation = responseReleased; }, { once: true });
          return click(input);
        });
        return handle;
      });
      const action = clickWithMutationCapability(expiringCapability(5000), link, 1400);
      await assert.rejects(action, /[Tt]imeout/u);
      assert.equal(requests, 1);
      assert.equal(responseReleasedAtCancellation, false);
      await page.waitForURL("https://fixture.invalid/receipt");
      assert.equal(await page.locator("output").textContent(), "saved");
    } finally { await browser.close(); }
  });

  it("preserves the configured default when the probe outlasts the control", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(175);
      await page.setContent("<button disabled>Save</button>");
      await assert.rejects(clickWithMutationCapability(expiringCapability(1000), page.getByRole("button")), /Timeout 175ms exceeded/u);
    } finally { await browser.close(); }
  });
});

it.each([false, true])("refuses a substituted pending job with a foreign checkbox set to %s", async foreignChecked => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await routeSweepFixture(page, foreignChecked);
    const scan = await ucpathSmartHrOperations.scanTerminationTransactions(
      () => undefined, page, { emplId: EID, effectiveDate: transactionRow().startDate }, OBSERVED_AT,
    );
    assert.ok(scan.state === "read");
    assert.equal(scan.employmentRecords?.[0]?.emplRecord, "0");
    await page.goto("https://fixture.invalid/job-1");
    await page.evaluate(() => {
      document.addEventListener("change", () => document.body.setAttribute("data-selected", "yes"));
    });
    await assert.rejects(
      ucpathSmartHrOperations.stagePendingTerminationSweep(() => undefined, page, sweepTarget([transactionRow()]), OBSERVED_AT),
      { message: "Review the pending terminations in UCPath, then start again." },
    );
    await assert.rejects(
      ucpathSmartHrOperations.commit(() => undefined, page, UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, expiringCapability(1000)),
      { message: "Review the pending terminations in UCPath, then start again." },
    );
    assert.equal(await page.locator("body").getAttribute("data-selected"), null);
    assert.equal(await page.locator('[id="SELECT$0"]').isChecked(), false);
    assert.equal(await page.locator('[id="SELECT$1"]').isChecked(), foreignChecked);
    assert.equal(await page.locator("#ALERTMSG").textContent(), "");
  } finally {
    await browser.close();
  }
});
