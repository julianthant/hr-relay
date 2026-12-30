import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { popupStop, walkPopup } from "./popup-focus.js";
import { STATE_RULES } from "./state-rules.js";

let shared: Browser;
beforeAll(async () => { shared = await chromium.launch({ headless: true }); });
afterAll(async () => { await shared.close(); });

it("grid arrows follow live focus without repeating appearance samples before a press", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<button data-state-rule-trigger>Dates</button>'
      + '<div id="dates" role="grid" data-state-rule-popup tabindex="0" aria-activedescendant="last">'
      + '<span id="first" data-state-rule-control="0">First</span><span id="last" data-state-rule-control="1">Last</span></div>');
    const tools = await page.evaluateHandle(() => {
      const grid = document.querySelector<HTMLElement>('[role="grid"]')!;
      grid.focus();
      grid.onkeydown = event => {
        if (event.key === "Escape") {
          grid.remove();
          document.querySelector("button")!.focus();
        } else {
          grid.setAttribute("aria-activedescendant", event.key === "ArrowLeft" ? "first" : "last");
        }
      };
      return { look: (element: Element) => [String(element.id === grid.getAttribute("aria-activedescendant"))] };
    });
    const samples: (string | null)[] = [];
    const read = async (sample = false) => {
      const stop = await tools.evaluate(popupStop, sample);
      samples.push(stop.index);
      if (samples.length === 2) await page.locator("#dates").evaluate(grid => grid.setAttribute("aria-activedescendant", "last"));
      return stop;
    };
    const found: string[] = [];
    const rings = new Map<string, boolean>();
    try {
      await walkPopup({ page, read, rings, count: 2 }, { grid: true, nested: false, id: "dates" }, found);
      assert.deepEqual(found, []);
      assert.deepEqual(samples, ["1", "0", "0", "1", "1"]);
      assert.deepEqual([...rings], [["0", true], ["1", true]]);
    } finally {
      await tools.dispose();
    }
  } finally {
    await browser.close();
  }
});

const focus = (page: Page) => STATE_RULES["named-and-focusable"].check({ page, storyId: "probe/rule/fixture",
  story: { title: "Fixture", render: () => null }, diagnostics: { seen: [], settle: async () => undefined }, dialogShapes: new Map() });

async function openPopover(fault: string) {
  const page = await shared.newPage();
  await page.setContent("<style>:focus {outline: 3px solid blue}</style>"
    + '<main><button>Dates</button><input aria-label="Search"><button>Export</button></main>'
    + '<div data-radix-popper-content-wrapper><div id="custom" role="dialog" aria-label="Custom date" data-state="open" tabindex="-1">'
    + "<button>Start</button><button>Middle</button><button>End</button></div></div>");
  await page.evaluate(problem => {
    const [dates, exporting, start, middle, end] = document.querySelectorAll("button");
    const search = document.querySelector("input")!;
    const panel = document.getElementById("custom")!;
    if (problem === "unnamed") middle.textContent = "";
    if (problem === "skipped") middle.tabIndex = -1;
    if (problem === "no ring") middle.style.outline = "none";
    if (problem === "skipped behind") exporting.tabIndex = -1;
    if (problem === "wrong trigger") {
      dates.setAttribute("aria-controls", "custom");
      dates.ariaExpanded = "true";
    }
    const leave = () => {
      panel.parentElement!.remove();
      if (problem === "focus guard") {
        document.body.insertAdjacentHTML("beforeend", '<span data-radix-focus-guard tabindex="0"></span>');
        document.querySelector<HTMLElement>("[data-radix-focus-guard]")!.focus();
      } else if (problem === "wrong trigger") search.focus();
      else if (problem !== "focus lost") dates.focus();
    };
    panel.onkeydown = event => {
      if (event.key === "Escape" && problem !== "stays open") leave();
      if (event.key !== "Tab" || document.activeElement !== end) return;
      event.preventDefault();
      start.focus();
    };
    start.focus();
  }, fault);
  return page;
}

const noReturn = "Escape did not return focus to the popup trigger";
it.each([
  ["no fault", []],
  ["unnamed", ['<button class=""> has no name']],
  ["skipped", ['"Middle" cannot be reached with the keyboard']],
  ["no ring", ['"Middle" shows no focus ring']],
  ["skipped behind", ['"Export" cannot be reached with the keyboard']],
  ["stays open", [noReturn, ...["Dates", "Search", "Export"].map(label => `"${label}" was not checked in a popup or on the page`)]],
  ["focus lost", [noReturn]],
  ["focus guard", [noReturn]],
  ["wrong trigger", [noReturn]],
] as const)("walks a looping popover and then the page behind it with %s", async (fault, expected) => {
  assert.deepEqual(await focus(await openPopover(fault)), expected);
});

it.each(["in-page dialog", "modal popover"])("leaves an open %s to the page walk", async kind => {
  const page = await openPopover("");
  await page.evaluate(surface => {
    const panel = document.getElementById("custom")!;
    if (surface === "modal popover") document.querySelector("main")!.ariaHidden = "true";
    else {
      panel.parentElement!.removeAttribute("data-radix-popper-content-wrapper");
      panel.onkeydown = event => { if (event.key === "Escape") panel.remove(); };
    }
  }, kind);
  assert.deepEqual(await focus(page), []);
  assert.equal(await page.getByRole("dialog", { name: "Custom date" }).isVisible(), true);
});
