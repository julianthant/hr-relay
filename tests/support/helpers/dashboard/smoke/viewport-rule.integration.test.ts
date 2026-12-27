import assert from "node:assert/strict";
import { chromium } from "playwright";
import { it } from "vitest";
import { fitsViewport } from "./viewport-rule.js";

it("measures a shared container once per viewport pass and checks each line against it", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<div style="width:60px;height:24px;overflow:hidden;font:16px/24px monospace;white-space:nowrap">'
      + '<span>OK</span><br><span>Long second line</span></div>');
    const reads = await page.evaluateHandle(() => {
      const container = document.querySelector("div")!;
      const rect = container.getBoundingClientRect.bind(container);
      let count = 0;
      container.getBoundingClientRect = () => {
        count += 1;
        return rect();
      };
      return () => count;
    });
    const check = () => fitsViewport({ page, storyId: "probe/rule/fixture", story: { title: "Fixture", render: () => null },
      diagnostics: { seen: [], settle: async () => undefined }, dialogShapes: new Map() });
    assert.deepEqual(await check(), [
      '"Long second line" is cut off sideways by its container',
      '"Long second line" is cut off at the bottom by its container',
    ]);
    assert.equal(await reads.evaluate(count => count()), 1);
    await page.evaluate(() => { document.querySelector("div")!.style.overflow = "visible"; });
    assert.deepEqual(await check(), []);
    assert.equal(await reads.evaluate(count => count()), 2);
  } finally {
    await browser.close();
  }
});
