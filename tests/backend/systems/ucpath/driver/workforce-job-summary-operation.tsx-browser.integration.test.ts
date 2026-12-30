import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

const jobSummaryPage = (blank: boolean) => `<!doctype html><html><body>
<input aria-label="Empl ID" id="emplid"><button id="search">Search</button>
<div id="detail" hidden>
  <span id="DERIVED_NAME_DISPLAY_NAME">Rivera Quinn</span><span id="PER_ORG_ASGN_VW_EMPLID">10800003</span>
  <a href="#" id="wl">Work Location</a><a href="#" id="ji">Job Information</a>
  <table id="tdgblWF_JOB_SUMM$0"><tr><td>EMP</td><td>0</td><td>01/31/2025</td><td>0</td></tr></table>
  <table id="tdgbrWF_JOB_SUMM$0"></table>
</div>
<script>
  const right = document.getElementById("tdgbrWF_JOB_SUMM$0");
  const fill = cells => { right.innerHTML = "<tr>" + cells.map(cell => "<td>" + cell + "</td>").join("") + "</tr>"; };
  document.getElementById("search").onclick = () => { document.getElementById("detail").hidden = false; };
  const blank = ${String(blank)};
  document.getElementById("wl").onclick = () => fill([blank ? "&nbsp;" : "40000001", "Position description", "UCS", "000412", "HOUSING/DINING/HOSPITALITY", "6840-1", "SDCMP", "Avery Example", ""]);
  document.getElementById("ji").onclick = () => {
    const job = [blank ? "" : "004921", "STDT 2", "PSS", "Active", "Variable", "17.60", "0.440000", "Nonexempt", blank ? "" : "06/30/2025", "", ""];
    if (blank) {
      fill(["", "Position description"]);
      setTimeout(() => fill(job), 500);
    } else {
      fill(job);
    }
  };
</script></body></html>`;

describe("Workforce Job Summary read in a real browser", () => {
  it.each([
    {
      name: "reads populated position and job code cells",
      campus: false,
      blank: false,
      positionNumber: { state: "present", value: "40000001" },
      jobCode: { state: "present", value: "004921" },
    },
    {
      name: "reads blank position and job code cells after the partial Work Location row clears",
      campus: false,
      blank: true,
      positionNumber: { state: "absent", reason: "the Workforce Job Summary Position Number cell rendered empty" },
      jobCode: { state: "absent", reason: "the Workforce Job Summary Job Code cell rendered empty" },
    },
    {
      name: "reopens the component after campus discovery lands on portal home before entering the EID",
      campus: true,
      blank: false,
      positionNumber: { state: "present", value: "40000001" },
      jobCode: { state: "present", value: "004921" },
    },
  ])("$name through the tsx loader", ({ campus, blank, positionNumber, jobCode }) => {
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { chromium } from "playwright";
      import { readWorkforceJobSummaryOnPage } from "./src/backend/systems/ucpath/driver/workforce-job-summary-operation.ts";
      import { UCPATH_WORKFORCE_JOB_SUMMARY_UI } from "./src/backend/systems/ucpath/driver/workforce-job-summary-ui-registry.ts";
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const visits = [];
        const component = UCPATH_WORKFORCE_JOB_SUMMARY_UI.url;
        const home = new URL("/portal", component).href;
        await page.route(home, route => {
          visits.push("portal");
          return route.fulfill({ contentType: "text/html", body: "<h1>Portal home</h1>" });
        });
        await page.route(component, route => {
          if (${String(campus)} && visits.length === 0) {
            visits.push("discovery");
            return route.fulfill({
              contentType: "text/html",
              body: '<script>history.replaceState(null, "", "/ucpathdiscovery")</script><a href="/portal">University of California, San Diego</a>',
            });
          }
          visits.push("component");
          return route.fulfill({ contentType: "text/html", body: ${JSON.stringify(jobSummaryPage(blank))} });
        });
        const read = await readWorkforceJobSummaryOnPage(() => undefined, page, { emplId: "10800003" }, "2026-11-17T10:00:00.000Z");
        assert.deepEqual(visits, ${JSON.stringify(campus ? ["discovery", "portal", "component"] : ["component"])});
        assert.equal(await page.locator("#emplid").inputValue(), "10800003");
        const row = read.summary?.jobRows[0];
        process.stdout.write(JSON.stringify({ state: read.state, rowCount: read.summary?.rowCount, positionNumber: row?.positionNumber, jobCode: row?.jobCode, jobTitle: row?.jobTitle }));
      } catch (error) { process.stdout.write(JSON.stringify({ failed: error.message.split("\\n")[0] })); }
      finally { await browser.close(); }
    `], { cwd: fileURLToPath(new URL("../../../../..", import.meta.url)), encoding: "utf8" });
    assert.deepEqual(JSON.parse(output), {
      state: "read",
      rowCount: 1,
      positionNumber,
      jobCode,
      jobTitle: { state: "present", value: "STDT 2" },
    });
  });
});

it("refuses ambiguous panes, frozen links and Action cells when reading Work-Study history", () => {
  const html = jobSummaryPage(false).replace("</body>", `
    <button role="tab" id="general">General</button>
    <span>1 of 1</span>
    <script>
      document.getElementById("general").onclick = () => {
        const left = document.getElementById("tdgblWF_JOB_SUMM$0");
        left.rows[0].id = "frozen";
        right.insertAdjacentHTML("beforebegin", '<table><tr><th id="action">Action</th><th id="reason">Reason</th></tr></table>');
        right.innerHTML = '<tr aria-labelledby="frozen"><td headers="action">Hire</td><td headers="reason">Transfer</td><td></td><td></td></tr>';
        const cells = right.rows[0].cells;
        switch (document.body.dataset.fault) {
          case "left":
            left.after(left.cloneNode(false));
            break;
          case "right":
            right.after(right.cloneNode(false));
            break;
          case "link":
            left.insertAdjacentHTML("afterend", '<div id="frozen" hidden></div>');
            break;
          case "shift":
            cells[0].headers = "reason";
            cells[1].headers = "action";
            break;
          case "double":
            cells[1].headers = "action";
            break;
        }
      };
    </script></body>`);
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { chromium } from "playwright";
    import { readHireHistory } from "./src/backend/systems/ucpath/driver/work-study-history.ts";
    import { UCPATH_WORKFORCE_JOB_SUMMARY_UI as ui } from "./src/backend/systems/ucpath/driver/workforce-job-summary-ui-registry.ts";
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const results = {};
      const html = ${JSON.stringify(html)};
      const target = { emplId: "10800003", emplRecord: "0", expectedName: "Rivera Quinn", positionNumber: "40000001" };
      for (const fault of ["valid", "left", "right", "link", "shift", "double"]) {
        const body = html.replace("<body>", '<body data-fault="' + fault + '">');
        await page.route(ui.url, route => route.fulfill({ contentType: "text/html", body }), { times: 1 });
        results[fault] = await readHireHistory(() => undefined, page, target) ?? null;
      }
      process.stdout.write(JSON.stringify(results));
    } finally {
      await browser.close();
    }
  `], { cwd: fileURLToPath(new URL("../../../../..", import.meta.url)), encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), { valid: "01/31/2025", left: null, right: null, link: null, shift: null, double: null });
});
