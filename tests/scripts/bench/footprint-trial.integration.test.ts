import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { showRunLogs } from "../../../scripts/bench/footprint-trial.js";

type PanelState = { view: "data" | "logs"; covered?: boolean };

function runPanel({ view, covered = false }: PanelState): string {
  const locked = covered ? "disabled" : "";
  const visibility = (shown: boolean) => shown && !covered ? "visible" : "hidden";
  return `<body data-presses="0"><section aria-label="Selected run logs">
    <button aria-label="Search logs" ${locked}>Search</button>
    <button data-switch aria-label="View ${view === "data" ? "logs" : "data"}" ${locked}>Switch</button>
    <div role="region" aria-label="Run data" style="visibility: ${visibility(view === "data")}">10000001</div>
    <div role="region" aria-label="Run logs" style="visibility: ${visibility(view === "logs")}">Opened the search page</div>
  </section><script>
    document.querySelector("[data-switch]").addEventListener("click", event => {
      const logs = event.currentTarget.getAttribute("aria-label") === "View logs";
      event.currentTarget.setAttribute("aria-label", logs ? "View data" : "View logs");
      document.querySelector("[aria-label='Run data']").style.visibility = logs ? "hidden" : "visible";
      document.querySelector("[aria-label='Run logs']").style.visibility = logs ? "visible" : "hidden";
      document.body.dataset.presses = String(Number(document.body.dataset.presses) + 1);
    });
  </script></body>`;
}

const REFUSED = '<section aria-label="Selected run logs"><div role="alert">These logs don\'t match this run.</div></section>';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser.close(); });

async function openPanel(html: string) {
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}

it.each([["data", "1"], ["logs", "0"]] as const)("reads visible Logs for a run that opens on %s", async (view, presses) => {
  const page = await openPanel(runPanel({ view }));
  await showRunLogs(page);
  expect(await page.getByRole("region", { name: "Run logs", exact: true }).isVisible()).toBe(true);
  expect(await page.getByRole("region", { name: "Run data", exact: true }).isVisible()).toBe(false);
  expect(await page.locator("body").getAttribute("data-presses")).toBe(presses);
});

it.each([
  ["covered Data", runPanel({ view: "data", covered: true })],
  ["covered Logs", runPanel({ view: "logs", covered: true })],
  ["a refused run", REFUSED],
])("refuses to report a Logs read on %s", async (_state, html) => {
  const page = await openPanel(html);
  page.setDefaultTimeout(500);
  await expect(showRunLogs(page)).rejects.toThrow("Timeout 500ms exceeded");
});
