import assert from "node:assert/strict";
import { chromium } from "playwright";
import { it } from "vitest";
import { createUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/interpreter.js";
import { SearchPersonOrgInputSchema, type SearchPersonOrgOutput } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { PersonLookupInput } from "../../../../../src/models/workflows/person-lookup/input.js";
import { derivePersonLookupOutcome, resolvePersonLookupIdentity } from "../../../../../src/rules/matching/person-lookup.js";
import { descriptorRuntimeNodes } from "../../../../../src/workflow-kit/workflow.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";

it("submits only the Kuali Employee ID through the Person Org interpreter", async () => {
  const search = descriptorRuntimeNodes(separationsDescriptor).find(node => String(node.id) === "name-search");
  assert.ok(search?.kind === "task");
  const input = SearchPersonOrgInputSchema.parse(search.bind({
    input: {},
    outputs: {
      document: { employee: { eid: { state: "present", value: "10800000" } } },
      plan: { employeeName: "Person, Deterministic" },
    },
  }));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: new URL(route.request().url()).pathname === "/fixture-person-org" ? `
        <input id="UC_ORG_SUM_VW_EMPLID" value="10800001">
        <input id="UC_ORG_SUM_VW_PARTNER_LAST_NAME" value="Stale">
        <input id="UC_ORG_SUM_VW_NAME_DISPLAY" value="Name">
        <button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN">Search</button>
        <p id="PTS_CRITTEXT_DISP" hidden>No matching values were found</p>
        <script>
          const searches = [];
          document.querySelector("button").onclick = () => {
            searches.push(Array.from(document.querySelectorAll("input"), field => field.value));
            document.body.dataset.searches = JSON.stringify(searches);
            document.querySelector("p").hidden = false;
          };
        </script>
      ` : `
        <a href="#search" role="link" steplabel="Person Organizational Summary">Person Organizational Summary</a>
        <iframe id="main_target_win0" src="/fixture-person-org"></iframe>
      `,
    }));
    const result = await createUcpathPersonOrgDriver(() => undefined, page).searchPersonOrg(input);
    assert.equal(result.selection.status, "not-found");
    const actual = await page.frameLocator("#main_target_win0").locator("body").getAttribute("data-searches");
    assert.deepEqual(JSON.parse(actual ?? "null"), [["10800000", "", ""]]);
  } finally {
    await browser.close();
  }
});

const eid = "10800000";

async function withEmploymentInstances(
  outcome: "detail" | "grid",
  laterStatus: "Active" | "Terminated",
  check: (search: (retainAssignments?: true) => Promise<SearchPersonOrgOutput>) => Promise<void>,
): Promise<void> {
  const instance = (section: number, grid: number, { record, unit, status, startDate, date }: { record: string; unit: string; status: string; startDate: string; date: string }) => `
    <table id="ACE_$ICField94$${String(section)}"><tr><td>
      <span id="PER_INST_EMP_VW_LAST_HIRE_DT$${String(section)}">${startDate}</span>
      <span id="PER_INST_EMP_VW_TERMINATION_DT$${String(section)}">${date}</span>
      <span id="PER_INST_EMP_VW_DESCR$${String(section)}">${status === "Terminated" ? "Appointment ended" : ""}</span>
      <table id="tdgbrPER_ASGN_EMP_VW$${String(grid)}">
        <tr><td>${record}</td><td>01/01/2025</td><td>${status}</td><td>${unit}</td>
          <td>40000000</td><td>100000</td><td>Library</td><td>001234</td><td>Assistant ${record}</td>
          <td></td><td>0.50</td><td>Student</td></tr>
      </table>
    </td></tr></table>`;
  const searchPage = `
    <input id="UC_ORG_SUM_VW_EMPLID">
    <input id="UC_ORG_SUM_VW_PARTNER_LAST_NAME">
    <input id="UC_ORG_SUM_VW_NAME_DISPLAY">
    <button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN" onclick="location.href='/${outcome}'">Search</button>`;
  const resultsPage = `
    <div id="win0divPTS_CFG_CL_STD_RSLGP$0"><span>View All</span></div>
    <table id="tdgbrPTS_CFG_CL_STD_RSL$0">
      <tr><td>${eid}</td><td>7</td><td>${laterStatus}</td><td>SDCMP</td><td>001234</td><td>Assistant 7</td>
        <td>Example</td><td>Pat Example</td>
        <td><a id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$IMG$0" href="/detail">Detail</a></td></tr>
    </table>`;
  const detailPage = `
    <span id="PERSON_NPC_VW_EMPLID">${eid}</span><span id="PERSON_NAME_NAME">Pat Example</span>
    <div id="win0div$ICField94GP$0"><span>View All</span></div>
    ${instance(0, 3, { record: "2", unit: "LACMP", status: "Terminated", startDate: "01/01/2025", date: "02/01/2025" })}
    ${instance(4, 9, { record: "7", unit: "SDCMP", status: laterStatus, startDate: "03/01/2025", date: laterStatus === "Active" ? "Active" : "09/01/2025" })}
    <button onclick="location.href='/grid'">Return to Search</button>`;
  const pages = new Map([["/search", searchPage], ["/grid", resultsPage], ["/detail", detailPage]]);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: pages.get(new URL(route.request().url()).pathname) ?? `
        <a href="#search" role="link" steplabel="Person Organizational Summary">Person Organizational Summary</a>
        <iframe id="main_target_win0" src="/search"></iframe>`,
    }));
    const input = SearchPersonOrgInputSchema.parse({ kind: "by-eid", emplId: eid });
    const driver = createUcpathPersonOrgDriver(() => undefined, page);
    await check(retainAssignments => driver.searchPersonOrg(input, retainAssignments));
  } finally {
    await browser.close();
  }
}

it.each(["detail", "grid"] as const)("reads the second employment instance's termination date from %s", async outcome => {
  await withEmploymentInstances(outcome, "Terminated", async search => {
    const result = await search(true);
    assert.deepEqual(result.results.map(row => [row.jobTitle, row.terminationDate]),
      [["Assistant 7", "09/01/2025"]]);
    const preferred = await search();
    assert.deepEqual(preferred.results.map(row => [row.jobTitle, row.terminationDate]),
      [["Assistant 7", "09/01/2025"]]);
  });
});

it.each(["detail", "grid"] as const)("reports active employment from %s when the preferred assignment is in the second instance", async outcome => {
  await withEmploymentInstances(outcome, "Active", async search => {
    const person = await search();
    const input = PersonLookupInput.parse({ emplId: eid, crmCheck: false });
    const identity = resolvePersonLookupIdentity({ input, person });
    assert.equal(derivePersonLookupOutcome({ input, identity }).state, "active");
    assert.deepEqual(person.results.map(row => [row.jobTitle, row.startDate, row.terminationDate, row.terminationReason]),
      [["Assistant 7", "03/01/2025", "", ""]]);
  });
});
