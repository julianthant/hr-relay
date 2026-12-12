import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { chromium, type Browser, type Page } from "playwright";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { assertChildFrameCaptureMasks, content, hiddenPasswordForm, html, pixel, readCapturePng } from "../../../support/helpers/browser/full-page-capture.js";
import { captureFullPage, FullPageCaptureRestoreError } from "../../../../src/backend/runtime/browser/full-page-capture.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function withPage(body: string, check: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  try {
    const page = await context.newPage();
    await page.setContent(html(body));
    await check(page);
  } finally { await context.close(); }
}

async function image(page: Page) {
  return readCapturePng(await captureFullPage(page, {
    assertCurrent: () => undefined,
    assertSafe: async () => undefined,
    afterCapture: async () => undefined,
    secretControls: 'input[type="password"], input[autocomplete="one-time-code"], input[autocomplete="current-password"], input[autocomplete="new-password"]',
    mask: () => [],
  }));
}

describe("whole-page capture", () => {
  it.each([1, 2, 3])("stops preparation when ownership expires after request %i", async request => {
    await withPage(content, async page => {
      const evaluations = vi.spyOn(page, "evaluate");
      const resize = page.setViewportSize.bind(page);
      let preparing = false;
      page.setViewportSize = async size => {
        await resize(size);
        evaluations.mockClear();
        preparing = true;
      };
      const revoked = new Error("capture ownership revoked");
      await assert.rejects(captureFullPage(page, {
        assertCurrent() {
          if (!preparing || evaluations.mock.calls.length < request) return;
          assert.equal(evaluations.mock.calls.length, request);
          throw revoked;
        },
        assertSafe: async () => {}, afterCapture: async () => {},
        secretControls: 'input[type="password"]', mask: () => [],
      }), revoked);
      assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
      assert.equal(await page.evaluate(() => "__relayCaptureSecrets" in window), false);
    });
  });

  it("captures a native viewport at the evidence size and leaves it under window control", async () => {
    const context = await browser.newContext({ viewport: null });
    try {
      const page = await context.newPage();
      await page.setContent(html(content));
      const dimensions = () => page.evaluate(() => [window.innerWidth, window.innerHeight]);
      const originalSize = await dimensions();
      const image = await captureFullPage(page, {
        assertCurrent: () => {}, assertSafe: async () => {}, afterCapture: async () => {},
        secretControls: 'input[type="password"]', mask: () => [],
      });
      const png = PNG.sync.read(Buffer.from(image.bytes));
      assert.deepEqual([png.width, png.height], [1280, 3000]);
      assert.deepEqual(pixel(png, 20, 20), [210, 20, 30]);
      assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
      assert.equal(page.viewportSize(), null);
      assert.deepEqual(await dimensions(), originalSize);
    } finally { await context.close(); }
  });

  it("masks same-origin and cross-origin child frame pixels on the native capture path", async () => {
    const context = await browser.newContext({ viewport: null });
    try { await assertChildFrameCaptureMasks(await context.newPage()); }
    finally { await context.close(); }
  });

  for (const change of ["attach", "detach", "reload"] as const) {
    it(`refuses native capture when a child frame changes during the screenshot (${change})`, async () => {
      const context = await browser.newContext({ viewport: null });
      try {
        const page = await context.newPage();
        const mask = '<div data-mask style="width:60px;height:40px;background:#123456"></div>';
        await page.route("https://capture.invalid/child", route => route.fulfill({ contentType: "text/html", body: html(mask) }));
        await page.setContent(html(mask + '<iframe name="child" src="https://capture.invalid/child" style="position:fixed;top:60px;left:60px"></iframe>'));
        const child = page.frame({ name: "child" });
        assert.ok(child);
        const connect = context.newCDPSession.bind(context);
        let screenshots = 0;
        context.newCDPSession = async target => {
          const session = await connect(target), send = session.send.bind(session);
          session.send = async (method, params) => {
            if (method === "Page.captureScreenshot") {
              screenshots++;
              assert.equal(await child.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "0");
              if (change === "attach") {
                await page.evaluate(markup => {
                  const frame = document.createElement("iframe");
                  frame.style.position = "fixed";
                  frame.srcdoc = markup;
                  document.body.append(frame);
                }, mask);
                await page.frameLocator("iframe").last().locator("[data-mask]").waitFor();
              } else if (change === "detach") {
                await page.locator('iframe[name="child"]').evaluate(element => element.remove());
              } else {
                await child.goto(child.url());
              }
            }
            return send(method, params);
          };
          return session;
        };
        await assert.rejects(() => captureFullPage(page, {
          assertCurrent: () => {}, assertSafe: async () => {}, afterCapture: async () => {},
          secretControls: 'input[type="password"]', mask: frame => [frame.locator("[data-mask]")],
        }), { name: "FullPageCaptureRefusedError", reason: "page-changed" });
        assert.equal(screenshots, 1);
        assert.equal(await page.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "1");
      } finally { await context.close(); }
    });
  }

  for (const target of ["window", "element", "iframe"] as const) {
    it(`captures the complete painted ${target} content as one image`, async () => {
      const body = target === "window" ? content : target === "element" ? `<div style="height:600px;overflow:auto">${content}</div>` : `<iframe style="border:0;width:100%;height:600px" srcdoc='${html(content)}'></iframe>`;
      await withPage(body, async page => {
        const png = await image(page);
        assert.equal(png.height, 3000);
        assert.deepEqual(pixel(png, 20, 20), [210, 20, 30]);
        assert.deepEqual(pixel(png, 20, 1500), [20, 210, 30]);
        assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
      });
    });
  }
  it("captures a page whose body scrolls under a clipped root as one image", async () => {
    await withPage(`<style>html{overflow:hidden;height:100%}body{height:100%;overflow-y:auto}</style>${content}`, async page => {
      const png = await image(page);
      assert.equal(png.height, 3000);
      assert.deepEqual(pixel(png, 20, 20), [210, 20, 30]);
      assert.deepEqual(pixel(png, 20, 1500), [20, 210, 30]);
      assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
      assert.equal(await page.evaluate(() => document.body.scrollTop), 0);
    });
  });
  it("captures a fixed-width grid viewport that scrolls on both axes, as the Kronos timecard does", async () => {
    const quadrants = '<div style="display:grid;grid-template-columns:1200px 1200px;grid-template-rows:1200px 1200px">'
      + '<div style="background:rgb(210,20,30)"></div><div style="background:rgb(20,210,30)"></div>'
      + '<div style="background:rgb(20,30,210)"></div><div style="background:rgb(230,200,20)"></div></div>';
    const grid = '<div style="display:flex;width:780px"><div class="ui-grid-viewport" style="width:80px;height:500px;overflow:hidden"><div style="height:2400px"></div></div>'
      + `<div class="ui-grid-viewport" id="data" style="width:700px;height:500px;overflow:auto">${quadrants}</div></div>`;
    await withPage(grid, async page => {
      const png = await image(page);
      assert.deepEqual(pixel(png, 10, 10), [210, 20, 30]);
      assert.deepEqual(pixel(png, png.width - 10, 10), [20, 210, 30]);
      assert.deepEqual(pixel(png, 10, png.height - 10), [20, 30, 210]);
      assert.deepEqual(pixel(png, png.width - 10, png.height - 10), [230, 200, 20]);
      assert.ok(png.width >= 2400 && png.height >= 2400, `stitched ${png.width}x${png.height}`);
      assert.deepEqual(await page.locator("#data").evaluate(el => [el.scrollLeft, el.scrollTop]), [0, 0]);
      assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
    });
  });
  it("stitches only grid pixels after a scroll handler changes the band geometry", async () => {
    const grid = '<div id="grid" style="width:700px;height:500px;overflow:auto">'
      + '<div style="width:1500px;height:900px;background:linear-gradient(to right,rgb(210,20,30) 670px,rgb(20,30,210) 670px)"></div></div>';
    await withPage(grid, async page => {
      await page.locator("#grid").evaluate(grid => {
        grid.addEventListener("scroll", () => {
          requestAnimationFrame(() => { grid.style.marginLeft = grid.scrollLeft > 0 ? "-40px" : "0"; });
        });
      });
      const png = await image(page);
      assert.deepEqual(pixel(png, 650, 100), [210, 20, 30]);
      assert.deepEqual(pixel(png, 670, 100), [20, 30, 210]);
      assert.deepEqual(pixel(png, 1499, 899), [20, 30, 210]);
      assert.deepEqual([png.width, png.height], [1500, 900]);
    });
  });
  for (const target of ["element", "iframe"] as const) {
    it(`captures the final20px of near-viewport ${target} overflow`, async () => {
      const nearViewport = '<div style="height:600px;background:rgb(210,20,30)"></div><div style="height:20px;background:rgb(20,30,210)"></div>';
      const body = target === "element" ? `<div style="height:600px;overflow:auto">${nearViewport}</div>` : `<iframe style="border:0;width:100%;height:600px" srcdoc='${html(nearViewport)}'></iframe>`;
      await withPage(body, async page => {
        const png = await image(page);
        assert.equal(png.height, 620);
        assert.deepEqual(pixel(png, 20, 610), [20, 30, 210]);
      });
    });
  }
  it("captures responsive wide content that fits after resizing", async () => {
    await withPage('<div style="width:100%;height:180px;background:rgb(20,30,210)"></div>', async page => {
      await page.setViewportSize({ width: 7000, height: 600 });
      const png = await image(page);
      assert.equal(png.width, 6000);
      assert.deepEqual(pixel(png, 5980, 20), [20, 30, 210]);
      assert.deepEqual(page.viewportSize(), { width: 7000, height: 600 });
    });
  });
  for (const target of ["element", "iframe"] as const) {
    it(`captures the bottom of a partially clipped ${target}`, async () => {
      const body = target === "element" ? `<div style="height:100px"></div><div id="offset-target" style="height:700px;overflow:auto;scroll-behavior:smooth">${content}</div>` : `<div style="height:100px"></div><iframe id="offset-target" style="border:0;width:100%;height:700px" srcdoc='${html(content)}'></iframe>`;
      await withPage(body, async page => {
        const style = await page.locator("#offset-target").getAttribute("style");
        const png = await image(page);
        assert.equal(png.height, 3000);
        assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
        assert.equal(await page.locator("#offset-target").getAttribute("style"), style);
        assert.equal(await page.evaluate(() => window.scrollY), 0);
      });
    });
  }
  it("captures all content when the original viewport is taller than a band", async () => {
    await withPage(content, async page => {
      await page.setViewportSize({ width: 800, height: 1440 });
      const png = await image(page);
      assert.equal(png.height, 3000);
      assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
      assert.deepEqual(page.viewportSize(), { width: 800, height: 1440 });
    });
  });
  it("captures all content after hiding a sticky overlay", async () => {
    await withPage(`<header style="position:sticky;top:0;height:80px;background:black">overlay</header>${content}`, async page => {
      const png = await image(page);
      assert.equal(png.height, 3000);
      assert.deepEqual(pixel(png, 20, 2980), [20, 30, 210]);
      assert.equal(await page.locator("header").evaluate(el => el.style.display), "");
    });
  });
  it("captures the viewport of a tall page whose root cannot scroll, as the Kuali action list's clipped 14962px body is", async () => {
    const clipped = '<style>html,body{height:100%;overflow:hidden}</style><div style="height:300px;background:rgb(210,20,30)"></div><div style="height:14662px;background:rgb(20,30,210)"></div>';
    await withPage(clipped, async page => {
      const png = await image(page);
      assert.equal(png.height, 600);
      assert.deepEqual(pixel(png, 20, 20), [210, 20, 30]);
      assert.deepEqual(pixel(png, 20, 590), [20, 30, 210]);
    });
  });
  it("captures to the bottom of a scroller clipped at a sub-pixel offset, as the Kronos timecard grid is", async () => {
    const grid = '<div style="height:120.1875px"></div><div style="height:700px;overflow:auto">'
      + '<div style="height:2000px;background:rgb(210,20,30)"></div><div style="height:191px;background:rgb(20,30,210)"></div></div>';
    await withPage(grid, async page => {
      const png = await image(page);
      assert.equal(png.height, 2191);
      assert.deepEqual(pixel(png, 20, 20), [210, 20, 30]);
      assert.deepEqual(pixel(png, 20, 2189), [20, 30, 210]);
    });
  });
  it("captures through the tsx loader the dashboard runs on", async () => {
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { chromium } from "playwright";
      import { captureFullPage } from "./src/backend/runtime/browser/full-page-capture.ts";
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.setContent(${JSON.stringify(html(`${content}${hiddenPasswordForm}`))});
        const capture = await captureFullPage(page, { assertCurrent: () => undefined, assertSafe: async () => undefined, mask: () => [],
          secretControls: 'input[type="password"]', afterCapture: async () => undefined });
        process.stdout.write(JSON.stringify({ height: capture.height }));
      } catch (error) { process.stdout.write(JSON.stringify({ failed: error.message.split("\\n")[0] })); }
      finally { await browser.close(); }
    `], { cwd: fileURLToPath(new URL("../../../..", import.meta.url)), encoding: "utf8" });
    assert.deepEqual(JSON.parse(output), { height: 3000 });
  });
  it("preserves an undefined capture failure and skips final authentication", async () => {
    await withPage(content, async page => {
      let finalProofs = 0;
      page.screenshot = async () => { runInNewContext("throw undefined"); return Buffer.alloc(0); };
      const capture = () => captureFullPage(page, {
        assertCurrent: () => undefined,
        assertSafe: async () => undefined,
        afterCapture: async () => { finalProofs += 1; },
        mask: () => [],
        secretControls: 'input[type="password"]',
      });
      await assert.rejects(capture(), (error: unknown) => error === undefined);
      assert.equal(finalProofs, 0);
      const resize = page.setViewportSize.bind(page);
      page.setViewportSize = async size => {
        if (size.width === 800) throw new Error("fixture restore failure");
        return resize(size);
      };
      await assert.rejects(capture(), error => error instanceof FullPageCaptureRestoreError
        && error.errors.length === 2 && error.errors[0] === undefined
        && error.errors[1] instanceof Error && error.errors[1].message === "fixture restore failure");
      assert.equal(finalProofs, 0);
      page.setViewportSize = resize;
    });
  });
});
