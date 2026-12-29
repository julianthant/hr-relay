// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import type { LogScreenshot } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { LogScreenshots } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-screenshots.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(HTMLElement.prototype, "scrollTo", () => {});
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const capture = (alt: string, system: string): LogScreenshot => ({ src: `/${alt}.svg`, alt, time: "09:32:38", width: 850, height: 1050, kind: "form", system, label: "Form" });
const first = capture("First", "UCPath");
const second = capture("Second", "Kuali");
const third = capture("Third", "Registrar");
const fourth = capture("Fourth", "Payroll");
const added = capture("Added", "Workday");
const GONE = "Previous screenshot no longer available";

function element(selector: string): HTMLElement {
  const match = document.querySelector<HTMLElement>(selector);
  assert.ok(match, `missing element: ${selector}`);
  return match;
}
const images = () => [...document.querySelectorAll<HTMLElement>(".log-viewer-image")];
const panes = () => images().map(node => node.getAttribute("alt"));
const turns = () => images().map(node => /rotate\((\d+)deg\)/u.exec(node.style.transform)?.[1]);
const notice = () => element('.log-viewer-caption [role="status"]').textContent;
const comparison = () => element('[aria-label="Comparison capture"]');
const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
const click = (node: HTMLElement) => act(async () => node.click());
const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const press = (node: HTMLElement, key: string) => act(async () => {
  node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});

async function compareFirst() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render([first, second, third, fourth]);
  await click(element(".log-capture-open"));
  await click(element('[aria-label="Compare captures"]'));
  assert.deepEqual(panes(), ["First", "Second"]);
  await act(async () => comparison().focus());
  await tick();
}
async function chooseThird() {
  await click(comparison());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent.startsWith("Registrar"));
  assert.ok(option);
  await click(option);
  await tick();
  assert.deepEqual(panes(), ["First", "Third"]);
}

describe("screenshot comparison chosen from the list", () => {
  it.each<[string, readonly LogScreenshot[], readonly string[]]>([
    ["disappears", [first, second, fourth], ["First", "Second"]],
    ["disappears as an earlier capture arrives", [added, first, second, fourth], ["First", "Added"]],
    ["takes the place of the selected capture", [third, second, fourth], ["Third", "Second"]],
  ])("keeps the notice and the shown captures when the choice %s, until the operator types another", async (_change, next, shown) => {
    await compareFirst();
    await chooseThird();
    const trigger = comparison();
    await act(async () => trigger.focus());
    await render(next);
    assert.deepEqual(panes(), shown);
    assert.equal(notice(), GONE);
    assert.equal(document.activeElement === trigger, true);
    await render(next.map(item => ({ ...item })));
    assert.deepEqual(panes(), shown);
    assert.equal(notice(), GONE);
    await press(trigger, "p");
    assert.deepEqual(panes(), [shown[0], "Fourth"]);
    assert.equal(notice(), "");
  });
  it("compares with the first capture when the operator opens the chosen one", async () => {
    await compareFirst();
    await chooseThird();
    await click(element('[aria-label="Capture selection"] button:nth-of-type(3)'));
    assert.deepEqual(panes(), ["Third", "First"]);
    assert.equal(notice(), "");
  });
  it("types a choice in the closed list without turning the images", async () => {
    await compareFirst();
    await press(comparison(), "r");
    assert.deepEqual(panes(), ["First", "Third"]);
    assert.deepEqual(turns(), ["0", "0"]);
    await press(element(".log-image-viewport"), "r");
    assert.deepEqual(turns(), ["90", "90"]);
    await press(element('[aria-label="Rotate image"]'), "r");
    assert.deepEqual(turns(), ["180", "180"]);
  });
});
