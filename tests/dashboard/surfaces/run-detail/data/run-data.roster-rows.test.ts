// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { LogPanel } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { workbookReferenceLogDecision, type WorkbookReferenceChoice } from "../../../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js";
import { ROSTER_A, ROSTER_B } from "../../../../support/fixtures/dashboard/roster-conflict-choice.js";
import { onboardingRosterChoice, workbookReferenceChoice } from "../../../../support/fixtures/workbook-reference-choice.js";

const TIME = "09:10:00";
const RECORDED: LogStep["entries"] = [
  { kind: "fields", id: "found", fields: [{ id: "eid", time: TIME, kind: "read", label: "Department", value: "Library" }] },
  { kind: "decision", id: "capture", time: TIME, decision: { title: "Screenshot", state: "recorded",
    screenshots: [{ src: "/artifacts/v1/person", alt: "Person page", time: "09:10:01", width: 850, height: 300, kind: "browser", system: "UCPath" }] } },
];
const choiceStep = (choice: WorkbookReferenceChoice, entries: LogStep["entries"] = []): LogStep => ({ id: "roster", title: "Read and validate hire data", time: TIME,
  entries: [...entries, { kind: "decision", id: "roster-choice", time: TIME, decision: workbookReferenceLogDecision(choice) }] });

let host: HTMLElement;
let root: Root;
const client = { fetchAuthenticatedResource: async (url: string) => ({ url: `blob:${url}`, release: () => undefined }) } as unknown as DashboardClient;
const show = (step: LogStep, key = "run") => act(async () => root.render(createElement(DashboardClientProvider, { client,
  children: createElement(TooltipProvider, null, createElement(LogPanel, { key, title: "Sample hire", steps: [step], timeline: [] })) })));
function region(name: string) {
  const shown = host.querySelector<HTMLElement>(`[role="region"][aria-label="${name}"]`);
  assert.ok(shown, `missing region: ${name}`);
  return shown;
}
const data = () => region("Run data");
async function switchTo(label: "View data" | "View logs") {
  const button = host.querySelector<HTMLButtonElement>(`header button[aria-label="${label}"]`);
  assert.ok(button, `missing button: ${label}`);
  await act(async () => { button.click(); });
}
const comparedLines = () => [...data().querySelectorAll("tbody tr")].map(row => [...row.querySelectorAll("th, td")].map(cell => cell.textContent));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollTo = () => undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("saved roster rows in the Data view", () => {
  it("compares the values that differ between the step's fields and its screenshots, with nothing to press", async () => {
    await show(choiceStep(onboardingRosterChoice([{ ...ROSTER_A, eid: "10000009" }, ROSTER_B]).choice, RECORDED));
    await switchTo("View data");
    assert.deepEqual([...data().querySelectorAll("h3")].map(heading => heading.textContent), ["Read and validate hire data"]);
    assert.deepEqual([...data().querySelectorAll("dl, table, figure")].map(node => node.tagName), ["DL", "TABLE", "FIGURE"]);
    assert.deepEqual(comparedLines(), [
      ["Row", ROSTER_A.label, ROSTER_B.label],
      ["Legal name", `${ROSTER_A.legalName} (differs)`, `${ROSTER_B.legalName} (differs)`],
      ["Employee ID", "Filled (differs)", "—No value (differs)"],
    ]);
    assert.deepEqual([...data().querySelectorAll("td[data-label]")].map(cell => cell.getAttribute("data-label")), ["Row 12", "Row 8", "Row 12", "Row 8"]);
    assert.doesNotMatch(data().textContent ?? "", /10000009|Sample lived name|sample\.hire@example\.test/u);
    assert.equal(data().querySelectorAll("table :is(button, input, a, [role], [tabindex])").length, 0);
  });

  it("leaves the choice list and its inline details in Logs as the operator left them", async () => {
    await show(choiceStep(onboardingRosterChoice().choice));
    const details = () => region("Run logs").querySelector<HTMLButtonElement>(`button[aria-label="Details for ${ROSTER_A.label}"]`);
    await act(async () => { details()?.click(); });
    assert.equal(region("Run logs").querySelectorAll('[role="radio"]').length, 3);
    assert.equal(region("Run logs").querySelectorAll("table").length, 0);
    await switchTo("View data");
    assert.equal(data().querySelectorAll("table").length, 1);
    await switchTo("View logs");
    assert.equal(details()?.getAttribute("aria-expanded"), "true");
  });

  it("follows the saved rows when a source changes and drops them once no choice is offered", async () => {
    await show(choiceStep(onboardingRosterChoice().choice));
    await switchTo("View data");
    const { choice } = onboardingRosterChoice([ROSTER_A, { ...ROSTER_B, version: 8, legalName: "Sample hire, third spelling" }]);
    await show(choiceStep(choice));
    assert.deepEqual(comparedLines().at(-1), ["Legal name", `${ROSTER_A.legalName} (differs)`, "Sample hire, third spelling (differs)"]);
    await show(choiceStep({ ...choice, resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] } }));
    assert.equal(data().textContent, "No data to show yet");
  });

  it("drops the previous run's rows and stays empty for a choice from another roster", async () => {
    await show(choiceStep(onboardingRosterChoice().choice));
    await switchTo("View data");
    assert.equal(data().querySelectorAll("table").length, 1);
    await show(choiceStep(workbookReferenceChoice().choice), "next");
    await switchTo("View data");
    assert.equal(data().textContent, "No data to show yet");
  });
});
