// @vitest-environment jsdom
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { Onboarding } from "../../../../src/dashboard/surfaces/shell/onboarding.js";
import { createServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { Folder } from "lucide-react";
import { categoryIcon, workflowNavigationGroups } from "../../../../src/dashboard/surfaces/shell/workflow-rail-model.js";
import { WorkflowRail } from "../../../../src/dashboard/surfaces/shell/workflow-rail.js";
import { SHELL_STORY_WORKFLOWS, SHELL_STORY_COUNTS_RUNNING } from "../../../support/fixtures/dashboard/shell-story-fixtures.js";
import { WorkflowNavigation } from "../../../../src/dashboard/surfaces/shell/workflow-navigation.js";
import { SessionsView } from "../../../../src/dashboard/surfaces/sessions/sessions-view.js";
import type { SessionWorker } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });
async function mount(node: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(node)); return host;
}

const standalone = { kind: "standalone" } as const;
const entries = [
  { id: "person-lookup", label: "Person Lookup", categoryId: "search", role: standalone, icon: "Search" as const },
  { id: "onbase", label: "OnBase", categoryId: "operations", role: standalone, icon: "Upload" as const },
  { id: "ocr", label: "OCR", categoryId: "operations", role: standalone, icon: "FileScan" as const },
];

it("keeps unlisted workflows in input order after the declared workflow order", () => {
  const ids = ["extra-z", "onbase-lookup", "extra-a", "person-lookup", "ucpath-transaction-lookup"];
  const groups = workflowNavigationGroups(ids.map(id => ({ ...entries[0], id, label: id })));
  assert.deepEqual(groups.flatMap(group => group.entries.map(node => node.entry.id)),
    ["person-lookup", "ucpath-transaction-lookup", "onbase-lookup", "extra-z", "extra-a"]);
});

it("announces running counts only in the workflow description", async () => {
  const rail = createElement(WorkflowRail, {
    workflows: SHELL_STORY_WORKFLOWS, counts: SHELL_STORY_COUNTS_RUNNING, active: "person-lookup", onSelect: () => undefined,
  });
  const host = await mount(createElement(TooltipProvider, null, rail));
  const row = host.querySelector('button[aria-label="Person Lookup"]');
  assert.equal(row?.getAttribute("aria-description"), "3 running");
  assert.equal(row?.textContent, "Person Lookup");
  assert.equal(host.querySelector('button[aria-label="Separations"]')?.getAttribute("aria-description"), null);
});

it("names the lookup category Lookup, not Search", () => {
  assert.equal(categoryIcon("Other workflows"), Folder);
  const labels = workflowNavigationGroups(entries).map(group => group.label);
  assert.ok(labels.includes("Lookup")); assert.ok(!labels.includes("Search"));
});

it("keeps every full workflow name keyboard accessible without any letter tiles", async () => {
  const groups = workflowNavigationGroups(entries);
  const nav = createElement(WorkflowNavigation, { groups, active: "ocr", onSelect: () => undefined, label: "Workflows" });
  const host = await mount(createElement(TooltipProvider, null, nav));
  for (const entry of entries) {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${entry.label}"]`);
    assert.ok(button);
    assert.equal(button.textContent, entry.label);
    assert.ok(button.querySelector("svg") === null);
    assert.equal(button.tabIndex, 0);
  }
  assert.equal(host.querySelector('button[aria-current="page"]')?.getAttribute("aria-label"), "OCR");
});

it("renders the expanded rail under category headings: one plain text row per workflow, an icon on each category heading, selected row announced", async () => {
  const groups = workflowNavigationGroups(entries);
  const host = await mount(createElement(TooltipProvider, null, createElement(WorkflowNavigation, { groups, active: "ocr", onSelect: () => undefined, label: "Workflows" })));
  assert.deepEqual([...host.querySelectorAll("h3")].map(heading => heading.textContent), groups.map(group => group.label));
  const rows = [...host.querySelectorAll<HTMLButtonElement>("li > button")];
  assert.equal(rows.length, entries.length);
  for (const row of rows) { assert.ok(!row.querySelector("svg")); assert.ok(!row.querySelector(".workflow-rail-initials")); }
  for (const heading of host.querySelectorAll("h3")) assert.ok(heading.querySelector("svg"));
  assert.equal(host.querySelector('button[aria-current="page"] .truncate')?.textContent, "OCR");
});

it("names every rail start button Start run: <workflow>, matching its tooltip", async () => {
  const groups = workflowNavigationGroups(entries);
  const host = await mount(createElement(TooltipProvider, null, createElement(WorkflowNavigation, { groups, active: "ocr", onSelect: () => undefined, onStart: () => undefined, canStart: () => true, label: "Workflows" })));
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("button.workflow-rail-start")];
  assert.deepEqual(buttons.map(button => button.getAttribute("aria-label")).sort(), entries.map(entry => `Start run: ${entry.label}`).sort());
  for (const button of buttons) assert.equal(button.getAttribute("data-hover-label"), button.getAttribute("aria-label"));
});

it("offers Reload when a saved setup stage has no server draft", async () => {
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("not called"); } });
  const host = await mount(createElement(Onboarding, { step: "ready", port: createServedOnboardingPort(client, () => {}),
    onDashboard: () => assert.fail("cannot finish without a draft") }));
  assert.equal(host.querySelector("h1")?.textContent, "Recovery unavailable");
  assert.equal(host.querySelector("main button")?.textContent, "Reload");
  assert.equal(host.querySelector("form") === null, true);
});

it("keeps three worker cards in one row that scrolls sideways from the keyboard", async () => {
  const worker = (id: string, workflow: string) => ({ id, label: id, workflow, state: "running", action: "Working", browsers: [] }) as unknown as SessionWorker;
  const host = await mount(createElement(TooltipProvider, null, createElement(SessionsView, { data: { state: "ready", workers: [worker("w1", "Separations"), worker("w2", "Person Lookup"), worker("w3", "OnBase")] },
    open: true, onOpenChange: () => undefined, workflows: [], onControl: () => undefined })));
  const strip = host.querySelector("[data-session-strip]"); assert.ok(strip);
  assert.ok(strip.classList.contains("overflow-x-auto")); assert.ok(!strip.classList.contains("flex-wrap"));
  assert.equal(strip.getAttribute("tabindex"), "0"); assert.equal(strip.getAttribute("aria-label"), "Workers");
  assert.equal(strip.querySelectorAll("article").length, 3);
});

it("shows the start-run plus on hover or keyboard focus only, so a click never leaves it stuck", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("src/dashboard/surfaces/shell/permanent-shell.css", "utf8");
  assert.ok(!css.includes("focus-within .workflow-rail-start"));
  assert.ok(css.includes(".workflow-rail-item:has(:focus-visible) .workflow-rail-start"));
});
