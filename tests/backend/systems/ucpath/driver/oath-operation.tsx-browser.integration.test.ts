import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { startOwnedChild } from "../../../../support/helpers/owned-child.js";

it("stages and saves one Oath Signature through the development loader", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { chromium } from "playwright";
    import { createUcpathOathOperations } from "./src/backend/systems/ucpath/driver/oath-operation.ts";
    import { UCPATH_PUBLIC_ORIGIN } from "./src/models/trust/sign-in-registry.ts";
    import { FingerprintSchema, PositiveIntSchema } from "./src/rules/identity/ids.ts";
    import { manualClock } from "./src/rules/time/clock.ts";
    import { mintMutationCapability } from "./src/workflow-kit/mutation-capability.ts";
    import { OATH_TARGET } from "./tests/support/fixtures/oath-signature.ts";

    const html = readFileSync(new URL("./tests/support/fixtures/ui/ucpath/oath-profile.html", import.meta.url), "utf8")
      .replace('<button name="action" value="search">', '<button formmethod="get" name="action" value="search">');

    async function check() {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ serviceWorkers: "block" });
        const posts = [];
        const dates = [];
        await page.route("**/*", async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== UCPATH_PUBLIC_ORIGIN) {
            await route.abort();
            return;
          }
          if (url.pathname !== "/fixture-frame") {
            await route.fulfill({ contentType: "text/html", body: '<iframe id="ptifrmtgtframe" name="TargetContent" src="/fixture-frame"></iframe>' });
            return;
          }
          const post = request.method() === "POST";
          const fields = post ? new URLSearchParams(request.postData()) : url.searchParams;
          if (post) {
            posts.push(Object.fromEntries(fields));
            dates.push(fields.get("date"));
          }
          const profile = post || fields.get("action") === "search";
          const fixture = { profile, dates, emplId: OATH_TARGET.emplId };
          await route.fulfill({ contentType: "text/html", body: html.replace("__FIXTURE__", JSON.stringify(fixture)) });
        });
        await page.goto(UCPATH_PUBLIC_ORIGIN);
        const clock = manualClock(new Date("2026-11-01T12:00:00.000Z"));
        const driver = createUcpathOathOperations({ page, clock, assertCurrent() {} });

        const staged = await driver.stageOathSignature(OATH_TARGET);
        assert.equal(staged.observation, "staged");
        assert.deepEqual(staged.dates, [OATH_TARGET.signatureDate]);
        assert.deepEqual(posts, []);

        const deadline = performance.now() + 5000;
        const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => deadline - performance.now());
        const saved = await driver.saveOathSignature(OATH_TARGET, capability);
        assert.deepEqual(posts, [{ action: "save", emplId: OATH_TARGET.emplId, date: "11/01/2026" }]);
        assert.equal(saved.observation, "persisted");
        assert.equal(saved.emplId, OATH_TARGET.emplId);
        assert.deepEqual(saved.dates, [OATH_TARGET.signatureDate]);
      } finally {
        await browser.close();
      }
    }

    process.stdin.resume();
    check().then(() => process.stdout.write("saved\\n"), error => {
      process.stdout.write(JSON.stringify(String(error)) + "\\n");
    });
  `;
  const owned = await startOwnedChild({
    command: process.execPath,
    args: ["--import", "tsx", "--input-type=module", "-e", script],
    readyMs: 20_000,
    stopMs: 5_000,
    async ready(child, signal) {
      const output = createInterface({ input: child.stdout });
      try {
        const result: unknown = (await once(output, "line", { signal }))[0];
        expect(result).toBe("saved");
      } finally {
        output.close();
      }
    },
  });
  await owned.stop();
});
