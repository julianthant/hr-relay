// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, vi } from "vitest";
import { RUN_START_DOOR_ID } from "../../../src/dashboard/app/dashboard-app-model.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { importWorkbook as importSpreadsheet } from "../../../src/rules/spreadsheets/workbook-io.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { disposeHttpRouteHarness, harness as backendHarness, type Harness as BackendHarness } from "../../support/helpers/backend/http-route-harness.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createFixtureBff } from "../../support/helpers/dashboard/served-fixtures/fixture-bff.js";

Element.prototype.scrollIntoView = () => {};
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
let library: BackendHarness | undefined;
const libraryHeaders = { host: "localhost", origin: "http://localhost", "content-type": "application/json" };
const savedWorkbooks = async () => (await library!.app.request("http://localhost/api/v1/workbooks/list", { headers: libraryHeaders })).json() as Promise<readonly { libraryId: string; name: string }[]>;
const openedWorkbook = async (libraryId: string) => (await library!.app.request(`http://localhost/api/v1/workbooks/${encodeURIComponent(libraryId)}`, { headers: libraryHeaders })).json() as Promise<{ workbook: { name: string; sheets: readonly { rows: readonly { cells: readonly { value: unknown }[] }[] }[] } }>;
const resetLaunchHarness = async () => {
  await act(async () => root?.unmount()); root = undefined;
  await disposeHttpRouteHarness(); library = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren(); localStorage.clear(); window.history.replaceState(null, "", "/");
};
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 35)); }); }
function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === name || node.textContent?.trim() === name);
  assert.ok(found, `missing ${name}`); return found;
}
async function click(node: HTMLElement) { await act(async () => { node.focus(); node.click(); }); await settle(); }
async function key(value: string) {
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", {key:value,bubbles:true,cancelable:true})); });
  await settle();
}
async function mount(overrides: Partial<DashboardClient> = {}) {
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const preview = createPersonPreferences("preview");
  const { app } = createFixtureBff();
  library = await backendHarness();
  const client: DashboardClient = {
    ...createDashboardClient({baseUrl:"http://fixture",fetchImpl:async (url,init) => { const { pathname, search } = new URL(String(url)); return pathname.startsWith("/api/v1/workbooks") ? library!.app.request(`http://localhost${pathname}${search}`, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...libraryHeaders } }) : app.request(String(url), init); }}),
    subscribeDay(input) { input.onDay(FIXTURE_DAY_WIRE); input.onState({state:"live"}); return { select() {}, close() {} }; },
    ...overrides,
  };
  const host=document.createElement("div"); document.body.append(host); root=createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider,{client,children:createElement(DashboardApp, { workflowComposition: workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows) }), previewPreferences: preview })})));
  await loadLazyPages();
  await settle();
}
it("command binding never renders implementation comment text", async () => {
  try {
    await mount();
    assert.doesNotMatch(document.body.textContent ?? "", /Keep the theme above providers|portalled toast surfaces inherit/u);
  } finally {
    await resetLaunchHarness();
  }
});

async function chooseSpreadsheet() {
  vi.stubGlobal("Worker", class {
    onmessage?: (event: MessageEvent) => void;
    terminate() {}
    postMessage(request: { kind: string; name: string; data: ArrayBuffer }) {
      assert.equal(request.kind, "import");
      void importSpreadsheet(request.name, request.data).then(value => this.onmessage?.(new MessageEvent("message", { data: { state: "ready", value } })));
    }
  });
  const bytes = new TextEncoder().encode("Name,Employee ID\nJordan Lee,10800000\n");
  const file = new File([bytes], "Focus roster.csv", { type: "text/csv" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const input = document.querySelector<HTMLInputElement>('input[type="file"][aria-label="Spreadsheet file"]'); assert.ok(input);
  await click(button("Import"));
  const localFile = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("From this computer"));
  assert.ok(localFile);
  await click(localFile);
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await settle();
  assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.value, "Focus roster");
}
for (const launch of ["external button", "keyboard shortcut"] as const) {
  for (const dismissal of ["Escape", "Close"] as const) {
    it(`${launch}: ${dismissal} restores the Run launch control after the real dialog unmounts`,async () => {
try {


      await mount();
      const door=button("Start run"); assert.equal(door.id,RUN_START_DOOR_ID);
      if(launch === "external button") await click(door);
      else { button("Settings").focus(); await key("r"); }
      const dialog=document.querySelector('[role="dialog"]'); assert.ok(dialog);
      assert.ok(dialog.contains(document.activeElement),"opening must move focus into the dialog");
      if(dismissal === "Escape") await key("Escape"); else await click(button(dismissal));
      assert.ok(document.querySelector('[role="dialog"]') === null);
      assert.ok(document.activeElement === door, `focus returned to ${document.activeElement?.tagName}, not the Run door`);

} finally {
await resetLaunchHarness();
}
});
  }
}

it("spreadsheet import is a Settings destination and leaves the Run launch focus intact", async () => {
try {
  await mount();
  const launcher = document.querySelector<HTMLButtonElement>("[data-assistant-launcher]"); assert.ok(launcher);
  await click(launcher); await click(launcher);
  await click(button("Start run"));
  const launch = document.querySelector('[role="dialog"]'); assert.ok(launch);
  assert.equal(launch.querySelectorAll('input[type="file"]').length, 0);
  assert.equal(document.querySelectorAll('#hub-panel-assistant input[type="file"]').length, 1);
  await key("Escape"); assert.ok(document.activeElement === button("Start run"));
  await click(button("Settings"));
  const link = [...document.querySelectorAll("a")].find(node => node.textContent?.trim() === "Spreadsheets"); assert.ok(link);
  await click(link);
  await chooseSpreadsheet();
  await vi.waitFor(() => assert.equal(button("Add to library").disabled, false));
  await click(button("Add to library"));
  await settle();
  assert.ok(document.querySelector('input[aria-label="Name"]') === null);
  const imported = (await savedWorkbooks()).find(record => record.name === "Focus roster"); assert.ok(imported);
  assert.equal((await openedWorkbook(imported.libraryId)).workbook.sheets[0].rows[1].cells[0].value, "Jordan Lee");
  assert.equal(new URLSearchParams(location.search).has("intake"), false);
} finally {
await resetLaunchHarness();
}
});
it.each(["Discard", "Spreadsheets"])("standalone spreadsheet import: %s closes the draft without registering or starting a run", async dismissal => {
try {
  let starts = 0;
  await mount({ submitStartPlan: async () => { starts++; throw new Error("unexpected start"); } }); await click(button("Settings"));
  const link = [...document.querySelectorAll("a")].find(node => node.textContent?.trim() === "Spreadsheets"); assert.ok(link); await click(link);
  const before = (await savedWorkbooks()).map(record => record.name);
  await chooseSpreadsheet();
  await click(button(dismissal));
  assert.ok(document.querySelector('input[aria-label="Name"]') === null);
  assert.deepEqual((await savedWorkbooks()).map(record => record.name), before);
  assert.equal(starts, 0);
  assert.equal(new URLSearchParams(location.search).has("intake"), false);
} finally {
await resetLaunchHarness();
}
});
