import assert from "node:assert/strict";
import { chromium } from "playwright";
import { it } from "vitest";
import { searchPersonOrgOnPage } from "../../../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { SearchPersonOrgInputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";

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

function resultRow(eid: string, index: number): string {
  return `<tr><td>${eid}</td><td>0</td><td>Active</td><td>SDCMP</td><td>001234</td><td>Assistant</td>
    <td>Example</td><td>Pat Example</td>
    <td><a id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$IMG$${index}" href="/detail">Detail</a></td></tr>`;
}

function employmentInstance(record: number, title: string, startDate: string): string {
  return `<table id="ACE_$ICField94$${record}"><tr><td>
    <span id="PER_INST_EMP_VW_LAST_HIRE_DT$${record}">${startDate}</span>
    <span id="PER_INST_EMP_VW_TERMINATION_DT$${record}">Active</span>
    <span id="PER_INST_EMP_VW_DESCR$${record}"></span>
    <table id="tdgbrPER_ASGN_EMP_VW$${record}"><tr>
      <td>${record}</td><td>01/01/2025</td><td>Active</td><td>SDCMP</td><td>40000000</td><td>100000</td>
      <td>Library</td><td>001234</td><td>${title}</td><td></td><td>0.50</td><td>Student</td>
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
