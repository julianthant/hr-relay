import assert from "node:assert/strict";
import { chromium } from "playwright";
import { it } from "vitest";
import { popupStop, walkPopup } from "./popup-focus.js";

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
