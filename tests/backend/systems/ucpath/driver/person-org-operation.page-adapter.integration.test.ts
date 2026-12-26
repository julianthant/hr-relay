import assert from "node:assert/strict";
import { chromium } from "playwright";
import { it, vi } from "vitest";
import * as compensationHistory from "../../../../../src/backend/systems/ucpath/driver/compensation-history.js";
import { compensationSourceReader } from "../../../../../src/backend/systems/ucpath/driver/compensation-source.js";
import { searchPersonOrgOnPage } from "../../../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { UCPATH_WORKFORCE_JOB_SUMMARY_UI } from "../../../../../src/backend/systems/ucpath/driver/workforce-job-summary-ui-registry.js";
import { SearchPersonOrgInputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import type { UcpathStoreDriver } from "../../../../../src/models/ui/ucpath-driver.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { COMP_HISTORY } from "../../../../support/fixtures/comp-update/job-history.js";
import { compensationPersonOrgAssignments } from "../../../../support/fixtures/ucpath-person-org.js";

const emplId = String(10_800_000);

function viewAll(header: string, contents: string, target = "body"): string {
  return `
    <div id="${header}"><a href="javascript:submitAction_win0()">View All</a></div>
    <template id="more">${contents}</template>
    <script>
      function submitAction_win0() {
        document.querySelector(${JSON.stringify(target)}).append(document.querySelector("#more").content);
        document.getElementById(${JSON.stringify(header)}).querySelector("a").textContent = "View 1";
      }
    </script>`;
}

function resultRow(eid: string, index: number, options: { record?: number; status?: string; unit?: string } = {}): string {
  return `<tr><td>${eid}</td><td>${options.record ?? 0}</td><td>${options.status ?? "Active"}</td><td>${options.unit ?? "SDCMP"}</td><td>001234</td><td>Assistant</td>
    <td>Example</td><td>Pat Example</td>
    <td><a id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$IMG$${index}" href="/detail">Detail</a></td></tr>`;
}

function employmentInstance(
  record: number,
  title: string,
  startDate: string,
  options: { department?: string; status?: string; unit?: string } = {},
): string {
  return `<table id="ACE_$ICField94$${record}"><tr><td>
    <span id="PER_INST_EMP_VW_LAST_HIRE_DT$${record}">${startDate}</span>
    <span id="PER_INST_EMP_VW_TERMINATION_DT$${record}">Active</span>
    <span id="PER_INST_EMP_VW_DESCR$${record}"></span>
    <table id="tdgbrPER_ASGN_EMP_VW$${record}"><tr>
      <td>${record}</td><td>01/01/2025</td><td>${options.status ?? "Active"}</td><td>${options.unit ?? "SDCMP"}</td><td>40000000</td><td>100000</td>
      <td>${options.department ?? "Library"}</td><td>001234</td><td>${title}</td><td></td><td>0.50</td><td>Student</td>
    </tr></table></td></tr></table>`;
}

it.each([
  { outcome: "detail", visits: ["/detail"] },
  { outcome: "grid", visits: ["/grid", "/detail", "/grid", "/detail"] },
])("retains all assignments after View All from $outcome", async ({ outcome, visits }) => {
  const pages = new Map([
    ["/search", `
      <input id="UC_ORG_SUM_VW_EMPLID">
      <input id="UC_ORG_SUM_VW_PARTNER_LAST_NAME">
      <input id="UC_ORG_SUM_VW_NAME_DISPLAY">
      <button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN" onclick="location.href='/${outcome}'">Search</button>`],
    ["/grid", `
      <p id="PTS_CRITTEXT_DISP">Search Results (2)</p>
      <table id="tdgbrPTS_CFG_CL_STD_RSL$0"><tbody id="results">
        ${resultRow(String(10_800_001), 0)}
      </tbody></table>
      ${viewAll("win0divPTS_CFG_CL_STD_RSLGP$0", resultRow(emplId, 1), "#results")}`],
    ["/detail", `
      <span id="PERSON_NPC_VW_EMPLID">${emplId}</span><span id="PERSON_NAME_NAME">Pat Example</span>
      ${employmentInstance(0, "Library Assistant", "01/01/2025")}
      <button onclick="location.href='/grid'">Return to Search</button>
      ${viewAll("win0div$ICField94GP$0", employmentInstance(1, "Research Assistant", "03/01/2025"))}`],
  ]);
  const actualVisits: string[] = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/grid" || path === "/detail") actualVisits.push(path);
      return route.fulfill({
        contentType: "text/html",
        body: pages.get(path) ?? `
          <a href="#search" role="link" steplabel="Person Organizational Summary">Person Organizational Summary</a>
          <iframe id="main_target_win0" src="/search"></iframe>`,
      });
    });

    const input = SearchPersonOrgInputSchema.parse({ kind: "by-eid", emplId });
    const output = await searchPersonOrgOnPage(() => undefined, page, input, true);

    assert.equal(output.selection.status, "resolved");
    assert.deepEqual(output.results.map(({ jobTitle, startDate }) => [jobTitle, startDate]), [
      ["Library Assistant", "01/01/2025"],
      ["Research Assistant", "03/01/2025"],
    ]);
    assert.deepEqual(actualVisits, visits);
  } finally {
    await browser.close();
  }
});

type CompensationAssignment = { record: number; title: string; department: string; status?: string; unit?: string };
type ReadCompensationSource = () => ReturnType<UcpathStoreDriver["readCompensationSource"]>;

function compensationPages(assignments: readonly CompensationAssignment[]): ReadonlyMap<string, string> {
  return new Map([
    ["/search", `
      <input id="UC_ORG_SUM_VW_EMPLID">
      <input id="UC_ORG_SUM_VW_PARTNER_LAST_NAME">
      <input id="UC_ORG_SUM_VW_NAME_DISPLAY">
      <button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN" onclick="location.href='/grid'">Search</button>`],
    ["/grid", `
      <table id="tdgbrPTS_CFG_CL_STD_RSL$0"><tbody id="results">
        ${resultRow(emplId, 0)}
        ${resultRow(String(10_800_001), 1, { record: 9 })}
        ${resultRow(emplId, 2, { record: 2, status: "Inactive" })}
      </tbody></table>
      ${viewAll("win0divPTS_CFG_CL_STD_RSLGP$0", resultRow(emplId, 3, { record: 1, status: "A", unit: "UCLA" }), "#results")}`],
    ["/detail", `
      <span id="PERSON_NPC_VW_EMPLID">${emplId}</span><span id="PERSON_NAME_NAME">Pat Example</span>
      ${assignments.map(row => employmentInstance(row.record, row.title, "01/01/2025", row)).join("")}
      <div id="win0div$ICField94GP$0"><a>View All</a></div>`],
    ["/psc/ucphrprd/EMPLOYEE/HRMS/c/NUI_FRAMEWORK.PT_AGSTARTPAGE_NUI.GBL", `
      <a href="#search" role="link" steplabel="Person Organizational Summary">Person Organizational Summary</a>
      <iframe id="main_target_win0" src="/search"></iframe>`],
  ]);
}

async function withCompensationSource(
  assignments: readonly CompensationAssignment[],
  check: (read: ReadCompensationSource, historyRecords: () => string[]) => Promise<void>,
) {
  const pages = compensationPages(assignments);
  const browser = await chromium.launch({ headless: true });
  const history = vi.spyOn(compensationHistory, "readCompensationHistory").mockImplementation(async (_assertCurrent, _page, job) =>
    COMP_HISTORY.map(row => ({ ...row, jobCode: job.jobCode, positionNumber: job.positionNumber })));
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    const fixtureOrigin = new URL("https://fixture.invalid");
    const ucpathOrigin = new URL(UCPATH_WORKFORCE_JOB_SUMMARY_UI.url).origin;
    const goto = page.goto.bind(page);
    vi.spyOn(page, "goto").mockImplementation((url, options) => {
      const target = new URL(url);
      assert.ok(target.origin === ucpathOrigin, "Unexpected Person Org navigation origin");
      target.host = fixtureOrigin.host;
      return goto(target.href, options);
    });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      const body = pages.get(url.pathname);
      if (url.origin !== fixtureOrigin.origin || body === undefined) return route.abort();
      return route.fulfill({ contentType: "text/html", body });
    });
    const read = compensationSourceReader(() => undefined, page, manualClock(new Date("2026-08-03T18:00:00Z")));
    await check(
      () => read({ emplId: EidSchema.parse(emplId) }, async () => undefined),
      () => history.mock.calls.map(([, , job]) => job.emplRecord),
    );
  } finally {
    history.mockRestore();
    await browser.close();
  }
}

const { hdh, nonHdh, secondHdh, inactiveHdh } = compensationPersonOrgAssignments;

it("rejects incomplete active Person Org assignments before reading compensation history", async () => {
  await withCompensationSource([hdh], async (read, historyRecords) => {
    await assert.rejects(read(), /Person Org assignment coverage is incomplete: details are missing active record "1"/u);
    assert.deepEqual(historyRecords(), []);
  });
});

it("reads compensation history for the one active HDH assignment in a complete Person Org detail", async () => {
  await withCompensationSource([hdh, nonHdh], async (read, historyRecords) => {
    const result = await read();
    assert.equal(result.state, "read");
    assert.deepEqual(result.job, {
      emplId, emplRecord: "0", expectedName: "Pat Example", positionNumber: "40000000", jobCode: "001234",
    });
    assert.deepEqual(historyRecords(), ["0"]);
  });
});

it("rejects multiple active HDH assignments in a complete Person Org detail before reading history", async () => {
  await withCompensationSource([hdh, secondHdh], async (read, historyRecords) => {
    await assert.rejects(read(), /multiple active HDH/u);
    assert.deepEqual(historyRecords(), []);
  });
});

it("returns no active HDH job for complete Person Org detail with non-HDH and inactive assignments", async () => {
  await withCompensationSource([{ ...nonHdh, record: 0, unit: "SDCMP" }, nonHdh, inactiveHdh], async (read, historyRecords) => {
    assert.deepEqual(await read(), { state: "no-active-job", observedAt: "2026-08-03T18:00:00.000Z" });
    assert.deepEqual(historyRecords(), []);
  });
});
