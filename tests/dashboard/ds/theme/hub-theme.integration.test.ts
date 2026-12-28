// @vitest-environment jsdom
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, it, vi } from "vitest";
import { useDemoTheme, type DemoTheme } from "../../../../src/dashboard/ds/theme/theme.js";
import type { PersonPreferencesPort } from "../../../../src/dashboard/lib/person-preferences.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../../src/models/config/person-preferences.js";

const hubTheme = readFileSync(resolve("src/dashboard/ds/theme/hub-theme.css"), "utf8");
const tokens = readFileSync(resolve("src/dashboard/ds/theme/tokens.css"), "utf8");
const SURFACE = "rgb(24, 24, 27)";
const page = `<html data-hub data-demo-theme="dark"><style>${hubTheme}
:root{--ds-surface-overlay:#18181b;--ds-surface-scrim:rgba(0,0,0,.66)}
#scrim{position:fixed;inset:0;background:var(--ds-surface-scrim)}
#dialog{position:fixed;left:20%;top:20%;width:60%;height:60%;background:var(--ds-surface-overlay)}</style>
<body><div id="scrim"></div><div id="dialog" role="dialog" tabindex="-1" data-state="open"><h2>Start run</h2></div></body></html>`;

const browsers: Browser[] = [];
afterAll(async () => { await Promise.all(browsers.map(browser => browser.close())); });

describe("a key press never makes the Run dialog see-through", () => {
  it.each(["'", "a", "Shift+'", "Tab"])("key %s keeps the surface and the scrim", async key => {
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const tab = await browser.newPage();
    await tab.setContent(page);
    await tab.locator("#dialog h2").click();
    await tab.keyboard.press(key);
    const paint = await tab.evaluate(() => ({
      focusVisible: document.querySelector("#dialog")!.matches(":focus-visible"),
      surface: getComputedStyle(document.querySelector("#dialog")!).backgroundColor,
      scrim: getComputedStyle(document.querySelector("#scrim")!).backgroundColor,
    }));
    if (key !== "Tab") assert.equal(paint.focusVisible, true);
    assert.equal(paint.surface, SURFACE);
    assert.equal(paint.scrim, "rgba(0, 0, 0, 0.66)");
  });
});

describe("keyboard focus is a 2px ring that leaves the control's own paint alone", () => {
  it("fits the calendar trigger ring inside the clipped date field", async () => {
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const tab = await browser.newPage();
    await tab.setContent(`<html data-hub><style>${tokens}${hubTheme}
      :root { --ui-info: blue; }
      </style><body><div class="ds-date-picker"><div class="date-input-group" style="overflow:hidden">
      <button class="date-picker__trigger">Choose date</button></div></div></body></html>`);
    await tab.keyboard.press("Tab");
    const ring = await tab.locator("button").evaluate(button => {
      const style = getComputedStyle(button);
      return [style.outlineWidth, style.outlineStyle, style.outlineOffset];
    });
    assert.deepEqual(ring, ["2px", "solid", "-3px"]);
  });

  it("Tab onto a button draws the ring and keeps fill and text", async () => {
    const browser = await chromium.launch({ headless: true });
    browsers.push(browser);
    const tab = await browser.newPage();
    await tab.setContent(`<html data-hub data-demo-theme="dark"><style>${hubTheme}
:root{--ds-focus-ring:rgb(157,196,255);--ds-focus-ring-w:2px;--ds-focus-ring-offset:1px}
button{background:rgb(1,2,3);color:rgb(4,5,6)}</style><body><button>Go</button></body></html>`);
    await tab.keyboard.press("Tab");
    const paint = await tab.evaluate(() => {
      const s = getComputedStyle(document.querySelector("button")!);
      return { width: s.outlineWidth, style: s.outlineStyle, color: s.outlineColor, bg: s.backgroundColor, ink: s.color };
    });
    assert.deepEqual(paint, { width: "2px", style: "solid", color: "rgb(157, 196, 255)", bg: "rgb(1, 2, 3)", ink: "rgb(4, 5, 6)" });
  });
});

it("marks selected Queue days, compact days and range endpoints in forced colors", async () => {
  const browser = await chromium.launch({ headless: true });
  browsers.push(browser);
  const tab = await browser.newPage({ forcedColors: "active" });
  await tab.setContent(`<style>${tokens}</style>
    <div style="background:Highlight;color:HighlightText;forced-color-adjust:none">Selection</div>
    <div class="ds-calendar"><div class="calendar__cell" data-selected="true">13</div></div>
    <div class="ds-calendar ds-calendar-compact">
      <div class="calendar__cell" data-selected="true">13</div>
      <div class="range-calendar__cell" data-selected="true"><span class="range-calendar__cell-button" data-selected="true">19</span></div>
      <div class="calendar__cell">20</div>
    </div>`);
  const [selection, queue, compact, endpoint, ordinary] = await tab.locator("body > div:first-child, .calendar__cell, .range-calendar__cell-button").evaluateAll(days =>
    days.map(day => {
      const style = getComputedStyle(day);
      return [style.backgroundColor, style.color];
    }));
  assert.deepEqual([queue, compact, endpoint], [selection, selection, selection]);
  assert.notDeepEqual(ordinary, selection);
});

function ThemeOwner({ port }: { port: PersonPreferencesPort }) {
  useDemoTheme(port);
  return null;
}

function renderTheme(root: ReturnType<typeof createRoot>, theme: DemoTheme) {
  const value = { ...NEUTRAL_PERSON_PREFERENCES, theme };
  const snapshot = { state: "ready", value } as const;
  const port: PersonPreferencesPort = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    change: async () => assert.fail("rendering a theme must not save preferences"),
  };
  act(() => root.render(createElement(ThemeOwner, { port })));
}

function assertTheme(theme: DemoTheme | null, switching: boolean) {
  assert.equal(document.documentElement.getAttribute("data-demo-theme"), theme);
  assert.equal(document.body.getAttribute("data-demo-theme"), theme);
  assert.equal(document.documentElement.hasAttribute("data-demo-theme-switching"), switching);
}

function themeFrames() {
  const pending = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    id += 1;
    pending.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => pending.delete(handle));
  function next() {
    assert.equal(pending.size, 1);
    const entry = pending.entries().next().value;
    assert.ok(entry);
    return entry;
  }
  function paint() {
    const [handle, callback] = next();
    pending.delete(handle);
    callback(0);
  }
  return { pending, next, paint };
}

it("keeps transitions suppressed through the replacement theme paint and cancels either frame on unmount", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames = themeFrames();
  const root = createRoot(document.createElement("div"));
  try {
    renderTheme(root, "dark");
    assertTheme("dark", true);
    frames.paint();
    const [, stale] = frames.next();
    renderTheme(root, "light");
    assertTheme("light", true);
    stale(0);
    assertTheme("light", true);
    frames.paint();
    assertTheme("light", true);
    frames.paint();
    assertTheme("light", false);
    assert.equal(frames.pending.size, 0);

    renderTheme(root, "dark");
    frames.paint();
    act(() => root.render(null));
    assert.equal(frames.pending.size, 0);
    assertTheme(null, false);

    renderTheme(root, "light");
    const [, outer] = frames.next();
    act(() => root.render(null));
    assert.equal(frames.pending.size, 0);
    outer(0);
    assert.equal(frames.pending.size, 0);
    assertTheme(null, false);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
