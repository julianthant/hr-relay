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
  vi.useRealTimers();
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
const GONE = "Previous screenshot no longer available";
const notice = () => document.querySelector('.log-viewer-caption [role="status"]')?.textContent;
async function pick(name: string) { await act(async () => choice(name).click()); }
async function click(name: string) { await act(async () => button(name).click()); }

describe("classified log screenshot viewer", () => {
  it("switches captures in order, bounds navigation and resets zoom for the selected form", async () => {
    await mount();
    await click("Enlarge screenshot captured at 09:32:38");
    assert.equal(button("Previous screenshot").disabled, true);
    assert.equal(button("Next screenshot").disabled, false);
    assert.equal(document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt"), "First form");
    await pick("100%");
    assert.equal((document.querySelector('[role="dialog"] .log-viewer-image') as HTMLImageElement).style.width, "850px");
    await click("Next screenshot");
    assert.equal(document.querySelector('[role="dialog"] .log-viewer-image')?.getAttribute("alt"), "Second form");
    assert.equal(choice("Fit width").checked, true);
    assert.equal(button("Next screenshot").disabled, true);
    await click("Previous screenshot");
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
  it("returns focus to the opener or the selected remaining screenshot in the same group", async () => {
    await mount();
    const first = button("Enlarge screenshot captured at 09:32:38");
    const second = button("Enlarge screenshot captured at 09:33:29");
    const unrelated = document.createElement("button");
    unrelated.className = "log-capture-open";
    document.body.prepend(unrelated);
    const close = async () => {
      await click("Close");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      assert.equal(document.querySelector('[role="dialog"]') === null, true);
    };
    vi.useFakeTimers();
    await act(async () => second.click());
    await click("Previous screenshot");
    await close();
    assert.equal(document.activeElement === second, true);
    await act(async () => second.click());
    await act(async () => root?.render(createElement(LogScreenshots, { screenshots: [captures[0]] })));
    assert.equal(second.isConnected, false);
    assert.equal(document.querySelector(".log-viewer-image")?.getAttribute("alt"), "First form");
    await close();
    assert.equal(document.activeElement === first, true);
  });
  it("returns to Run logs when the open group empties and respects focus moved outside", async () => {
    const logs = document.createElement("div");
    logs.setAttribute("role", "region");
    logs.setAttribute("aria-label", "Run logs");
    logs.tabIndex = 0;
    const outside = document.createElement("button");
    document.body.append(logs, outside);
    root = createRoot(logs);
    const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
    vi.useFakeTimers();
    await render(captures);
    await click("Enlarge screenshot captured at 09:33:29");
    await render([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(document.activeElement === logs, true);
    await render(captures);
    await click("Enlarge screenshot captured at 09:32:38");
    await click("Close");
    outside.focus();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(document.activeElement === outside, true);
  });
  it("keeps the selected source through shrinking groups and drops a missing comparison", async () => {
    const third = { ...captures[0], src: "/third.svg", alt: "Third form" };
    await mount([...captures, third]);
    const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
    const panes = () => [...document.querySelectorAll(".log-viewer-image")].map(node => node.getAttribute("alt"));
    const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Capture selection"] button')];
    const pressed = () => tabs().map(tab => tab.getAttribute("aria-pressed"));
    await click("Enlarge screenshot captured at 09:33:29");
    assert.deepEqual(panes(), ["Second form"]);
    assert.deepEqual(pressed(), ["false", "true", "false"]);
    await act(async () => tabs()[0].click());
    assert.deepEqual(panes(), ["First form"]);
    assert.deepEqual(pressed(), ["true", "false", "false"]);
    const second = tabs()[1];
    await act(async () => second.click());
    assert.deepEqual(panes(), ["Second form"]);
    assert.deepEqual(pressed(), ["false", "true", "false"]);
    await render([captures[0], third, captures[1]]);
    assert.deepEqual(panes(), ["Second form"]);
    assert.deepEqual(pressed(), ["false", "false", "true"]);
    assert.equal(tabs()[2] === second, true);
    await click("Compare captures");
    assert.deepEqual(panes(), ["Second form", "First form"]);
    assert.equal(notice(), "");
    await render([captures[1], third]);
    assert.deepEqual(panes(), ["Second form", "Third form"]);
    assert.equal(notice(), GONE);
    assert.deepEqual(pressed(), ["true", "false"]);
    assert.equal(tabs()[0] === second, true);
    await pick("100%");
    await render([third]);
    assert.deepEqual(panes(), ["Third form"]);
    assert.equal(document.querySelector('[aria-label="Capture selection"]') === null, true);
    assert.equal(choice("100%").checked, true);
    assert.equal(document.querySelector('[aria-label="Comparison capture"]') === null, true);
    assert.equal(button("Next screenshot").disabled, true);
    assert.equal(button("Previous screenshot").disabled, true);
    await render([]);
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
  });
  it("keeps the compared capture through insertion, reordering and refresh, and follows a deliberate choice", async () => {
    const third = { ...captures[0], src: "/third.svg", alt: "Third form" };
    const added = { ...captures[0], src: "/added.svg", alt: "Added form" };
    await mount([...captures, third]);
    const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
    const panes = () => [...document.querySelectorAll(".log-viewer-image")].map(node => node.getAttribute("alt"));
    await click("Enlarge screenshot captured at 09:33:29");
    await click("Previous screenshot");
    await click("Compare captures");
    assert.deepEqual(panes(), ["First form", "Second form"]);
    const compared = document.querySelectorAll(".log-viewer-image")[1];
    for (const next of [[added, ...captures, third], [third, captures[1], added, captures[0]], [captures[1], captures[0]].map(item => ({ ...item })), [...captures, third]]) {
      await render(next);
      assert.deepEqual(panes(), ["First form", "Second form"]);
      assert.equal(document.querySelectorAll(".log-viewer-image")[1] === compared, true);
      assert.equal(notice(), "");
    }
    await click("Comparison capture");
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].at(-1);
    assert.ok(option);
    await act(async () => option.click());
    assert.deepEqual(panes(), ["First form", "Third form"]);
    await render([third, added, ...captures]);
    assert.deepEqual(panes(), ["First form", "Third form"]);
    await click("Previous screenshot");
    assert.deepEqual(panes(), ["Added form", "Third form"]);
  });
  it.each<[string, () => Promise<void>]>([
    ["a new capture", () => click("Next screenshot")],
    ["leaving the comparison", () => click("Compare captures")],
    ["closing the viewer", async () => {
      await click("Close");
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      await click("Enlarge screenshot captured at 09:33:29");
    }],
  ])("says a shown capture is gone until %s", async (_choice, settle) => {
    const third = { ...captures[0], src: "/third.svg", alt: "Third form", time: "09:34:10" };
    await mount([...captures, third]);
    const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(LogScreenshots, { screenshots })));
    await click("Enlarge screenshot captured at 09:32:38");
    await click("Compare captures");
    await render([captures[1], third]);
    assert.deepEqual([...document.querySelectorAll(".log-viewer-image")].map(node => node.getAttribute("alt")), ["Second form", "Third form"]);
    assert.equal(notice(), GONE);
    await render([captures[1], { ...third }]);
    assert.equal(notice(), GONE);
    await settle();
    assert.equal(notice(), "");
  });
  it("reuses the selected protected preview and viewer when earlier captures disappear", async () => {
    const fetchAuthenticatedResource = vi.fn().mockResolvedValue({ url: "blob:retained", release: vi.fn() });
    const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const retained = { ...captures[1], src: "/artifacts/v1/retained" };
    const render = (screenshots: readonly LogScreenshot[]) => act(async () => root?.render(createElement(DashboardClientProvider, {
      client, children: createElement(LogScreenshots, { screenshots }),
    })));
    await render([captures[0], retained]);
    await click("Enlarge screenshot captured at 09:33:29");
    await pick("100%");
    const reads = fetchAuthenticatedResource.mock.calls.length;
    const image = document.querySelector(".log-viewer-image");
    assert.ok(image);
    await render([{ ...retained }]);
    assert.equal(document.querySelector(".log-viewer-image") === image, true);
    assert.equal(choice("100%").checked, true);
    assert.equal(fetchAuthenticatedResource.mock.calls.length, reads);
  });
  it("discards pending and failed decodes when the client changes at the same path", async () => {
    const decode = Promise.withResolvers<void>();
    vi.stubGlobal("Image", class { src = ""; decode() { return decode.promise; } });
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const render = (client: DashboardClient) => act(async () => root?.render(createElement(DashboardClientProvider, {
      client, children: createElement(LogScreenshots, { screenshots: [{ ...captures[0], src: "/artifacts/v1/capture" }] }),
    })));
    const first = { url: "blob:first", release: vi.fn() };
    await render({ fetchAuthenticatedResource: vi.fn().mockResolvedValue(first) } as unknown as DashboardClient);
    const old = document.querySelector("img");
    assert.ok(old);
    await act(async () => old.dispatchEvent(new Event("load")));
    const next = Promise.withResolvers<typeof first>();
    const fetchAuthenticatedResource = vi.fn().mockReturnValue(next.promise);
    const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
    await render(client);
    assert.equal(first.release.mock.calls.length, 1);
    assert.equal(document.querySelector("img") === null, true);
    assert.ok(document.querySelector('[aria-label="Loading screenshot"]'));
    await act(async () => next.resolve({ url: "blob:second", release: vi.fn() }));
    await act(async () => decode.reject(new Error("old decode")));
    await render(client);
    assert.equal(fetchAuthenticatedResource.mock.calls.length, 1);
    const current = document.querySelector("img");
    assert.ok(current);
    assert.equal(current.getAttribute("src"), "blob:second");
    await act(async () => current.dispatchEvent(new Event("error")));
    assert.ok(button("Retry"));
    await render({ fetchAuthenticatedResource: vi.fn().mockResolvedValue({ url: "blob:third", release: vi.fn() }) } as unknown as DashboardClient);
    assert.equal(document.querySelector('[role="alert"], figcaption button') === null, true);
    assert.equal(document.querySelector("img")?.getAttribute("src"), "blob:third");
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
  it("restores preview controls when a new client loads the same refused screenshot", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const screenshots = [{ ...captures[0], src: "/artifacts/v1/capture" }];
    const render = (client: DashboardClient) => act(async () => root?.render(createElement(DashboardClientProvider, {
      client, children: createElement(LogScreenshots, { screenshots }),
    })));
    await render({ fetchAuthenticatedResource: vi.fn().mockRejectedValue(new Error("refused")) } as unknown as DashboardClient);
    assert.ok(document.querySelector('[role="alert"]'));
    assert.ok(button("Retry"));
    assert.equal(document.querySelector(".log-capture-expand, .log-form-hint") === null, true);
    const fetchAuthenticatedResource = vi.fn().mockResolvedValue({ url: "blob:recovered", release: vi.fn() });
    await render({ fetchAuthenticatedResource } as unknown as DashboardClient);
    assert.equal(fetchAuthenticatedResource.mock.calls.length, 1);
    assert.equal(document.querySelector("img")?.getAttribute("src"), "blob:recovered");
    assert.equal(document.querySelector('[role="alert"], figcaption button') === null, true);
    assert.ok(document.querySelector(".log-capture-expand"));
    assert.ok(document.querySelector(".log-form-hint"));
  });
  it("refetches when Retry follows a refused authenticated fetch", async () => {
    const fetchAuthenticatedResource = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValueOnce({ url: "blob:retried", release: vi.fn() });
    const client = { fetchAuthenticatedResource } as unknown as DashboardClient;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(LogScreenshots, { screenshots: [{ ...captures[0], src: "/artifacts/v1/capture" }] }) })));
    assert.ok(document.querySelector('[role="alert"]'));
    await act(async () => { [...document.querySelectorAll("button")].find(node => node.textContent === "Retry")?.click(); });
    assert.equal(fetchAuthenticatedResource.mock.calls.length, 2);
    assert.equal(document.querySelector("img")?.getAttribute("src"), "blob:retried");
  });
});
