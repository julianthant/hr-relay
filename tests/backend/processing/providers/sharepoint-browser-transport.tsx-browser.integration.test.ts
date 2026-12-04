import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

it("downloads a full block and its remainder in Chromium through the development loader", () => {
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { chromium } from "playwright";
    import { sharePointBrowserTransport } from "./src/backend/processing/providers/sharepoint-browser-transport.ts";

    const origin = "https://example.test";
    const url = origin + "/_api/web/file";
    const bytes = Buffer.concat([Buffer.alloc(64 * 1024, 80), Buffer.from([81, 82, 83])]);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route(origin + "/", route => route.fulfill({ contentType: "text/html", body: "<title>Fixture</title>" }));
      await page.route(url, route => route.fulfill({ contentType: "application/octet-stream", body: bytes }));
      await page.goto(origin);
      const controller = await page.evaluateHandle(() => new AbortController());
      const result = await page.evaluate(sharePointBrowserTransport, { controller, origin, url, kind: "xlsx", limit: bytes.length });
      assert.equal(result.failed, false);
      assert.equal(result.cleanupFailed, false);
      const chunks = result.chunks.map(chunk => Buffer.from(chunk, "base64"));
      assert.deepEqual(chunks.map(chunk => chunk.length), [64 * 1024, 3]);
      assert.equal(Buffer.concat(chunks).compare(bytes), 0);
    } finally {
      await browser.close();
    }
  `], { cwd: fileURLToPath(new URL("../../../..", import.meta.url)) });
});
