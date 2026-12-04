import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const employmentPage = `
  <table id="ACE_$ICField94$0"><tr><td>
    <span id="PER_INST_EMP_VW_LAST_HIRE_DT$0">01/01/2025</span>
    <span id="PER_INST_EMP_VW_TERMINATION_DT$0">02/01/2025</span>
    <span id="PER_INST_EMP_VW_DESCR$0">Appointment ended</span>
    <table id="tdgbrPER_ASGN_EMP_VW$0"><tr><td>2</td><td>Terminated</td></tr></table>
  </td></tr></table>
  <table id="ACE_$ICField94$4"><tr><td>
    <span id="PER_INST_EMP_VW_LAST_HIRE_DT$4">03/01/2025</span>
    <span id="PER_INST_EMP_VW_TERMINATION_DT$4">Active</span>
    <span id="PER_INST_EMP_VW_DESCR$4"></span>
    <table id="tdgbrPER_ASGN_EMP_VW$9"><tr><td>7</td><td>Active</td></tr></table>
  </td></tr></table>`;

it("reads exact employment-instance dates in Chromium through the development loader", () => {
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { chromium } from "playwright";
    import { readPersonOrgEmploymentInstances } from "./src/backend/systems/ucpath/driver/person-org-detail.ts";
    import { UCPATH_PERSON_ORG_DETAIL_RECIPE } from "./src/backend/systems/ucpath/driver/ui-person-org-detail.ts";

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(${JSON.stringify(employmentPage)});
      const grids = page.locator('[id^="tdgbrPER_ASGN_EMP_VW$"]');
      const read = () => readPersonOrgEmploymentInstances(() => undefined, grids, UCPATH_PERSON_ORG_DETAIL_RECIPE);
      assert.deepEqual(await read(), [
        { cells: [["2", "Terminated"]], dates: {
          startDate: "01/01/2025", terminationDate: "02/01/2025", terminationReason: "Appointment ended",
        } },
        { cells: [["7", "Active"]], dates: {
          startDate: "03/01/2025", terminationDate: "", terminationReason: "",
        } },
      ]);
      const date = page.locator('[id="PER_INST_EMP_VW_TERMINATION_DT$4"]');
      await date.evaluate(element => element.after(element.cloneNode(true)));
      await assert.rejects(read, /requires exactly one terminationDate field/);
      await date.evaluateAll(elements => elements.forEach(element => element.remove()));
      await assert.rejects(read, /requires exactly one terminationDate field/);
    } finally {
      await browser.close();
    }
  `], { cwd: fileURLToPath(new URL("../../../../..", import.meta.url)) });
});
