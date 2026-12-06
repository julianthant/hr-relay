import { captureFullPage, FullPageCaptureRefusedError } from "../../../../src/backend/runtime/browser/full-page-capture.js";
import { holdNativeViewport } from "../../../../src/backend/runtime/browser/native-viewport.js";
import { DEFAULT_BROWSER_LAUNCHER } from "../../../../src/backend/runtime/browser/native-browser.js";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { it } from "vitest";
import { assertChildFrameCaptureMasks } from "../../../support/helpers/browser/full-page-capture.js";

it("keeps headed evidence independent of native window size and gives resizing back after capture", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-headed-capture-")));
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: root, extensionDirectory: "", nativeOnly: true,
    headless: false, acceptDownloads: false, downloadsPath: root, viewport: null });
  try {
    const page = context.pages()[0]; assert.ok(page);
    assert.equal(page.viewportSize(), null);
    await page.setContent(`<style>body{margin:0}main{height:2400px;background:#123456}
      @media(min-width:1100px) and (min-height:1000px){main{background:linear-gradient(#fedcba 0 50%,#123456 50%)}}</style>
      <main><div data-mask style="position:absolute;top:40px;left:0;width:70px;height:30px;background:#000"></div></main>`);
    const cdp = await context.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    const dimensions = () => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const resize = (width: number, height: number) => cdp.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
    const capture = (sampleLabels?: readonly string[]) => captureFullPage(page, {
      assertCurrent: () => {}, assertSafe: async () => {}, secretControls: 'input[type="password"]',
      ...(sampleLabels === undefined ? {} : { sampleLabels }),
      mask: frame => [frame.locator("[data-mask]")], afterCapture: async () => {},
    });
    const opening = await page.evaluate(() => ({ width: window.outerWidth, height: window.outerHeight,
      workWidth: screen.availWidth, workHeight: screen.availHeight }));
    assert.ok(opening.width <= opening.workWidth && opening.height <= opening.workHeight);
    await resize(650, 500);
    await expect.poll(async () => (await dimensions()).width).toBeLessThan(700);
    const small = await dimensions();
    const baseline = await capture();
    const pixels = PNG.sync.read(Buffer.from(baseline.bytes));
    const pixel = (y: number) => {
      const offset = (y * pixels.width + 20) * 4;
      return [...pixels.data.subarray(offset, offset + 3)];
    };
    assert.deepEqual(pixel(20), [254, 220, 186]);
    assert.deepEqual(pixel(50), [255, 0, 255]);
    assert.deepEqual(pixel(pixels.height - 20), [18, 52, 86]);
    assert.equal(await page.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "1");
    const matchesBaseline = async () => {
      const image = await capture();
      assert.deepEqual([image.width, image.height], [baseline.width, baseline.height]);
      assert.equal(Buffer.compare(image.bytes, baseline.bytes), 0);
    };
    assert.equal(page.viewportSize(), null);
    await expect.poll(dimensions).toEqual(small);
    await resize(850, 650);
    await expect.poll(async () => (await dimensions()).width).toBeGreaterThan(small.width);
    const large = await dimensions();
    await matchesBaseline();
    await expect.poll(dimensions).toEqual(large);
    const connect = context.newCDPSession.bind(context);
    let resized = false, disturbMask = false;
    context.newCDPSession = async target => {
      const session = await connect(target), send = session.send.bind(session);
      session.send = async (method, params) => {
        if (method === "Page.captureScreenshot" && !resized) {
          await resize(650, 500);
          await expect.poll(async () => (await cdp.send("Browser.getWindowBounds", { windowId })).bounds.width).toBeLessThan(700);
          assert.deepEqual(await dimensions(), { width: 1280, height: 1200 });
          resized = true;
        }
        if (method === "Page.captureScreenshot" && disturbMask) {
          await page.locator("[data-mask]").evaluate(element => {
            element.style.setProperty("opacity", "1", "important");
            element.style.setProperty("opacity", "0", "important");
          });
        }
        return send(method, params);
      };
      return session;
    };
    await matchesBaseline();
    assert.equal(resized, true);
    assert.equal(page.viewportSize(), null);
    await expect.poll(dimensions).toEqual(small);

    const readHeldViewport = holdNativeViewport(page, () => {}, async () => {
      await resize(850, 650);
      await expect.poll(async () => (await cdp.send("Browser.getWindowBounds", { windowId })).bounds.width).toBeGreaterThan(800);
      return dimensions();
    });
    assert.deepEqual(await readHeldViewport(), small);
    await expect.poll(dimensions).toEqual(large);
    const labelled = await capture(["Synthetic evidence"]);
    assert.equal(labelled.width, baseline.width);
    assert.ok(labelled.height > baseline.height);
    disturbMask = true;
    await assert.rejects(() => capture(), FullPageCaptureRefusedError);
    assert.equal(await page.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "1");
    await cdp.detach();
  } finally { await context.close(); }
});

it("masks same-origin and cross-origin child frame pixels in headed evidence", async () => {
  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext({ viewport: null });
    try { await assertChildFrameCaptureMasks(await context.newPage()); }
    finally { await context.close(); }
  } finally { await browser.close(); }
});
