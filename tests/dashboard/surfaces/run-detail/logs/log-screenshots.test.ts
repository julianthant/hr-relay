// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot,type Root } from "react-dom/client";
import { afterEach,describe,it,vi } from "vitest";
import type { LogScreenshot } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { LogScreenshots } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-screenshots.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(HTMLElement.prototype, "scrollTo", () => {});
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
const captures: readonly LogScreenshot[] = [
  { src: "/first.svg", alt: "First form", time: "09:32:38", width: 850, height: 1050, kind: "form", system: "UCPath", label: "Termination" },
  { src: "/second.svg", alt: "Second form", time: "09:33:29", width: 850, height: 1150, kind: "form", system: "Kuali", label: "Separation" },
];
async function mount(screenshots = captures) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
}

const refresh = (screenshots: readonly LogScreenshot[]) =>
  act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
function button(name: string): HTMLButtonElement {
  const match = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === name || node.textContent === name);
  assert.ok(match, `missing button: ${name}`);
  return match;
}
function choice(name: string): HTMLInputElement {
  const match = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(node => node.closest("label")?.textContent === name);
  assert.ok(match, `missing choice: ${name}`);
  return match;
}
async function pick(name: string) { await act(async () => choice(name).click()); }
async function click(name: string) { await act(async () => button(name).click()); }

describe("classified log screenshot viewer", () => {
  it("distinguishes repeated thumbnail references and keeps the selected and compared images on refresh", async () => {
    const [first, other] = captures;
    const second = { ...first, src: other.src, alt: other.alt };
    const title = (ordinal: number) => `UCPath · Termination · 09:32:38 · Capture ${ordinal}`;
    await mount([first, second, first]);
    assert.deepEqual([...document.querySelectorAll(".log-capture-open")].map(node => node.getAttribute("aria-label")),
      [1, 2, 3].map(index => `Enlarge screenshot captured at 09:32:38, UCPath · Termination · Capture ${index}`));
    await click("Enlarge screenshot captured at 09:32:38, UCPath · Termination · Capture 2");
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    const dialogTitle = () => document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent;
    const panes = () => [...dialog.querySelectorAll(".log-image-viewport")].map(node => node.getAttribute("aria-label"));
    const images = () => [...dialog.querySelectorAll(".log-viewer-image")].map(node => node.getAttribute("alt"));
    const tabs = () => [...dialog.querySelectorAll(".log-capture-tab")].map(node => [node.getAttribute("aria-label"), node.getAttribute("aria-pressed")]);
    assert.equal(dialogTitle(), title(2));
    assert.deepEqual(tabs(), [[title(1), "false"], [title(2), "true"], [title(3), "false"]]);
    await click("Compare captures");
    await click("Comparison capture");
    const choices = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const comparison = (ordinal: number) => `Capture ${ordinal} · 09:32:38 · UCPath · Termination`;
    assert.deepEqual(choices.map(option => option.textContent), [comparison(1), comparison(3)]);
    await act(async () => choices[1].click());
    assert.equal(button("Comparison capture").querySelector('[data-slot="select-value"]')?.textContent, comparison(3));
    assert.deepEqual(panes(), [title(2), title(3)].map(name => `${name}, screenshot image`));
    assert.deepEqual(images(), ["Second form", "First form"]);

    await refresh([{ ...second }, { ...first }, first]);
    assert.equal(dialogTitle(), title(1));
    assert.deepEqual(tabs(), [[title(1), "true"], [title(2), "false"], [title(3), "false"]]);
    assert.deepEqual(panes(), [title(1), title(3)].map(name => `${name}, screenshot image`));
    assert.deepEqual(images(), ["Second form", "First form"]);
    await click("Next screenshot");
    assert.deepEqual(panes(), [title(2), title(3)].map(name => `${name}, screenshot image`));
  });

  it("keeps the surviving comparison in its original viewport when the selected screenshot disappears", async () => {
    const [first, second] = captures;
    const third = { ...first, src: "/third.svg", alt: "Third form", time: "09:34:29" };
    await mount([first, second, third]);
    await click("Enlarge screenshot captured at 09:33:29");
    await click("Compare captures");
    const viewports = () => document.querySelectorAll<HTMLElement>(".log-image-viewport");
    const comparison = viewports()[1];
    assert.equal(comparison.querySelector("img")?.alt, "First form");
    const scroll = vi.spyOn(comparison, "scrollTo");
    await refresh([first, third]);
    assert.equal(viewports()[0].querySelector("img")?.alt, "Third form");
    assert.ok(viewports()[1] === comparison);
    assert.equal(comparison.querySelector("img")?.alt, "First form");
    assert.equal(scroll.mock.calls.length, 0);
    scroll.mockRestore();
    assert.equal(document.querySelector(".log-viewer-caption [role=status]")?.textContent, "Previous screenshot no longer available");
  });

  it.each(["toggle", "change"])("keeps the visible replacement when the operator uses the comparison %s", async action => {
    const [first, second] = captures;
    const third = { ...first, src: "/third.svg", alt: "Third form", time: "09:34:29" };
    const fourth = { ...second, src: "/fourth.svg", alt: "Fourth form", time: "09:35:29" };
    await mount([first, second, third, fourth]);
    await click("Enlarge screenshot captured at 09:33:29");
    await click("Compare captures");
    await refresh([first, third, fourth]);
    const images = () => [...document.querySelectorAll<HTMLImageElement>(".log-viewer-image")].map(image => image.alt);
    assert.deepEqual(images(), ["Third form", "First form"]);
    if (action === "toggle") {
      await click("Compare captures");
      assert.deepEqual(images(), ["Third form"]);
      await click("Compare captures");
    } else {
      await click("Comparison capture");
      const choice = document.querySelector<HTMLElement>('[role="option"][data-value="2"]');
      assert.ok(choice);
      await act(async () => choice.click());
    }
    assert.deepEqual(images(), ["Third form", action === "toggle" ? "First form" : "Fourth form"]);
    assert.ok(document.querySelector(".log-viewer-caption [role=status]") === null);
  });

  it.each(["selected", "compared"])("shows the remaining image and a notice when the %s screenshot goes away", async missing => {
    await mount();
    await click("Enlarge screenshot captured at 09:32:38");
    await click("Compare captures");
    assert.equal(document.querySelectorAll(".log-image-viewport").length, 2);
    const remaining = missing === "selected" ? captures[1] : captures[0];
    await refresh([remaining]);
    assert.equal(document.querySelector(".log-viewer-caption [role=status]")?.textContent, "Previous screenshot no longer available");
    assert.equal(document.querySelectorAll(".log-image-viewport").length, 1);
    assert.equal(document.querySelector(".log-viewer-image")?.getAttribute("alt"), remaining.alt);
    assert.ok(document.querySelector('[aria-label="Comparison capture"]') === null);
  });

  it("switches captures in order, bounds navigation and resets zoom for the selected form", async () => {
    await mount();
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(457);
    await click("Enlarge screenshot captured at 09:32:38");
    width.mockRestore();
    assert.equal(button("Previous screenshot").disabled, true);
    assert.equal(button("Next screenshot").disabled, false);
    assert.equal(document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt"), "First form");
    const viewport = document.querySelector<HTMLElement>(".log-image-viewport");
    assert.ok(viewport);
    const scroll = vi.spyOn(viewport, "scrollTo");
    await pick("100%");
    assert.deepEqual(scroll.mock.calls, [[{ top: 0, left: 0 }]]);
    function checkImage(imageWidth: string, imageHeight: string, degrees: number) {
      const image = document.querySelector('[role="dialog"] .log-viewer-image');
      assert.ok(image instanceof HTMLImageElement);
      assert.equal(image.style.width, imageWidth);
      assert.equal(image.style.height, imageHeight);
      assert.equal(image.style.transform, `translate(-50%, -50%) rotate(${degrees}deg)`);
      const stage = image.closest(".log-image-stage");
      assert.ok(stage instanceof HTMLElement);
      assert.equal(stage.style.width, degrees === 90 ? imageHeight : imageWidth);
      assert.equal(stage.style.height, degrees === 90 ? imageWidth : imageHeight);
    }
    checkImage("850px", "1050px", 0);
    scroll.mockClear();
    viewport.scrollTop = 240;
    viewport.scrollLeft = 80;
    const checkPosition = () => {
      assert.ok(document.querySelector(".log-image-viewport") === viewport);
      assert.equal(viewport.scrollTop, 240);
      assert.equal(viewport.scrollLeft, 80);
      assert.deepEqual(scroll.mock.calls, []);
    };
    await click("Zoom in");
    checkPosition();
    checkImage("1062.5px", "1312.5px", 0);
    await click("Rotate image");
    checkPosition();
    checkImage("1062.5px", "1312.5px", 90);
    await click("Next screenshot");
    assert.deepEqual(scroll.mock.calls, [[{ top: 0, left: 0 }]]);
    checkImage("425px", "575px", 0);
    assert.equal(document.querySelector(".log-dimensions")?.textContent, "850 × 1150");
    assert.equal(document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt"), "Second form");
    assert.equal(choice("Fit width").checked, true);
    assert.equal(button("Next screenshot").disabled, true);
    scroll.mockClear();
    await click("Previous screenshot");
    assert.deepEqual(scroll.mock.calls, [[{ top: 0, left: 0 }]]);
    scroll.mockRestore();
    assert.equal(document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt"), "First form");
    await pick("Whole image");
    assert.equal(choice("Whole image").checked, true);
  });
  it("leaves arrow keys to the size radios and moves captures only from the image viewport", async () => {
    await mount();
    await click("Enlarge screenshot captured at 09:32:38");
    const alt = () => document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt");
    const press = async (target: Element, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    const radio = choice("Fit width");
    radio.focus();
    assert.equal((await press(radio, "ArrowRight")).defaultPrevented, false);
    assert.equal(alt(), "First form");
    const viewport = document.querySelector('[role="dialog"] .log-image-viewport');
    assert.ok(viewport);
    await press(viewport, "ArrowRight");
    assert.equal(alt(), "Second form");
  });
  it("gives each capture one open control and the full-form scroll cue", async () => {
    await mount();
    const group = document.querySelector('[aria-label="Screenshots"]');
    assert.ok(group);
    assert.equal(group.querySelectorAll("button").length, 2);
    assert.equal(group.querySelectorAll(".log-form-hint").length, 2);
    assert.equal(group.querySelector(".log-form-hint")?.textContent, "Full form · open to scroll");
  });
  it("shows a distinct missing-image alert without treating it as an empty group", async () => {
    await mount([captures[0]]);
    const image = document.querySelector("img");
    assert.ok(image);
    await act(async () => image.dispatchEvent(new Event("error")));
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not load screenshot/);
    assert.equal(document.querySelector(".log-capture-header")?.textContent, "UCPathFull form");
    assert.match(document.querySelector("figcaption")?.textContent ?? "", /Termination/u);
    assert.equal(document.querySelector("img") === null, true);
    await click("Retry");
    assert.ok(document.querySelector("img"));
    assert.equal(document.querySelector('[role="alert"]') === null, true);
  });
  it("rejects declared-dimension mismatches and leaves other captures intact", async () => {
    vi.stubGlobal("Image", class { src = ""; naturalWidth = 400; naturalHeight = 400; decode() { return Promise.resolve(); } });
    await mount();
    const image = document.querySelector("img");
    assert.ok(image);
    Object.defineProperties(image, { naturalWidth: { value: 400 }, naturalHeight: { value: 400 } });
    await act(async () => image.dispatchEvent(new Event("load")));
    assert.equal(document.querySelectorAll('[role="alert"]').length, 1);
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /expected 850 × 1050, received 400 × 400/u);
    assert.equal(document.querySelectorAll("img").length, 1);
  });
  it("validates source dimensions independently of a scaled SVG's displayed metrics", async () => {
    vi.stubGlobal("Image", class { src = ""; naturalWidth = 850; naturalHeight = 1050; decode() { return Promise.resolve(); } });
    await mount([captures[0]]);
    const image = document.querySelector("img");
    assert.ok(image);
    Object.defineProperties(image, { naturalWidth: { value: 487 }, naturalHeight: { value: 602 } });
    await act(async () => image.dispatchEvent(new Event("load")));
    assert.equal(document.querySelector('[role="alert"]') === null, true);
    assert.ok(document.querySelector("img"));
  });
  it("refuses a source decode failure even when displayed dimensions match", async () => {
    vi.stubGlobal("Image", class { src = ""; decode() { return Promise.reject(new Error("decode-failed")); } });
    await mount();
    const image = document.querySelector("img");
    assert.ok(image);
    Object.defineProperties(image, { naturalWidth: { value: 850 }, naturalHeight: { value: 1050 } });
    await act(async () => image.dispatchEvent(new Event("load")));
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not load screenshot/u);
    assert.equal(document.querySelectorAll("img").length, 1);
  });
  it("has no capture controls for an empty group", async () => {
    await mount([]);
    assert.equal(document.querySelector("button") === null, true);
    assert.equal(document.querySelector("figure") === null, true);
  });
  it("loads protected captures through the authenticated fetch and releases them on unmount", async () => {
    const release = vi.fn();
    const client = { fetchAuthenticatedResource: vi.fn(async () => ({ url: "blob:capture", release })) } as unknown as DashboardClient;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(LogScreenshots, { screenshots: [{ ...captures[0], src: "/artifacts/v1/capture" }] }) })));
    assert.equal(document.querySelector("img")?.getAttribute("src"), "blob:capture");
    await act(async () => root?.unmount()); root = undefined;
    assert.equal(release.mock.calls.length, 1);
  });
  it("shows the screenshot failure state when the authenticated fetch is refused", async () => {
    const client = { fetchAuthenticatedResource: vi.fn(async () => { throw new Error("refused"); }) } as unknown as DashboardClient;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(LogScreenshots, { screenshots: [{ ...captures[0], src: "/artifacts/v1/capture" }] }) })));
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not load screenshot/);
  });
  it("refetches when Retry follows a refused authenticated fetch", async () => {
    const release = vi.fn();
    const fetchAuthenticatedResource = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValueOnce({ url: "blob:retried", release });
    const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const screenshots = [{ ...captures[0], src: "/artifacts/v1/capture" }];
    const children = createElement(LogScreenshots, { screenshots, presentation: "submit" });
    await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
    const opener = button("Enlarge screenshot captured at 09:32:38");
    assert.equal(fetchAuthenticatedResource.mock.calls.length, 1);
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not load screenshot/u);
    assert.ok(document.querySelector(".log-capture-expand, .log-form-hint, time") === null);
    await click("Retry");
    assert.equal(fetchAuthenticatedResource.mock.calls.length, 2);
    assert.equal(document.querySelector("img")?.getAttribute("src"), "blob:retried");
    assert.ok(document.querySelector('[role="alert"]') === null);
    assert.equal(document.querySelector("figcaption")?.textContent, "Termination09:32:38");
    assert.equal(document.querySelector("time")?.textContent, "09:32:38");
    assert.ok(button("Enlarge screenshot captured at 09:32:38") === opener);
    assert.ok(opener.querySelector(".log-capture-expand"));
    assert.equal(opener.querySelector(".log-form-hint")?.textContent, "Full form · open to scroll");
    assert.equal(release.mock.calls.length, 0);
    await act(async () => root?.unmount());
    root = undefined;
    assert.equal(release.mock.calls.length, 1);
  });
});
