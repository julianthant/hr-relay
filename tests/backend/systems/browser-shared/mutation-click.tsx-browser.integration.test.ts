import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";

async function runClickProbe(probe: string) {
  const script = `
    import assert from "node:assert/strict";
    import { setTimeout as delay } from "node:timers/promises";
    import { chromium } from "playwright";
    import { clickWithMutationCapability } from "./src/backend/systems/browser-shared/mutation-click.ts";
    import { FingerprintSchema, PositiveIntSchema } from "./src/rules/identity/ids.ts";
    import { mintMutationCapability } from "./src/workflow-kit/mutation-capability.ts";

    async function check() {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.setContent('<button onclick="this.dataset.clicks = Number(this.dataset.clicks) + 1" data-clicks="0">Save</button>');
        const locator = page.getByRole("button", { name: "Save" });
        const deadline = performance.now() + 5000;
        const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => deadline - performance.now());
        await (${probe})({ page, locator, capability, clickWithMutationCapability, mintMutationCapability, PositiveIntSchema, FingerprintSchema, delay, assert });
      } finally {
        await browser.close();
      }
    }

    process.stdin.resume();
    check().then(() => process.stdout.write("clicked\\n"), error => {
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
        expect(result).toBe("clicked");
      } finally {
        output.close();
      }
    },
  });
  await owned.stop();
}

it.each(["locator", "element handle"])("dispatches one Save click through the development loader using %s", async entry => {
  await runClickProbe(`async ({ locator, capability, clickWithMutationCapability, assert }) => {
    const target = ${JSON.stringify(entry)} === "locator" ? locator : await locator.elementHandle();
    await clickWithMutationCapability(capability, target, 5000);
    assert.equal(await locator.getAttribute("data-clicks"), "1");
  }`);
});

it("charges browser sample transport time against the probe deadline", async () => {
  await runClickProbe(`async ({
    locator, clickWithMutationCapability, mintMutationCapability, PositiveIntSchema, FingerprintSchema, delay, assert,
  }) => {
    const handle = await locator.elementHandle();
    const evaluate = handle.evaluate.bind(handle);
    let budget = 5000;
    handle.evaluate = async (...args) => {
      const sample = await evaluate(...args);
      await delay(150);
      budget = 50;
      return sample;
    };
    const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => budget);
    await assert.rejects(clickWithMutationCapability(capability, handle, 5000), /probe deadline/u);
    assert.equal(await locator.getAttribute("data-clicks"), "0");
  }`);
});

it("observes the Save click before its navigation replaces the document", async () => {
  await runClickProbe(`async ({ page, capability, clickWithMutationCapability, delay, assert }) => {
    const receipt = "https://fixture.invalid/receipt";
    let requests = 0;
    await page.route(receipt, async route => {
      requests++;
      await delay(50);
      await route.fulfill({ contentType: "text/html", body: "<output>saved</output>" });
    });
    await page.setContent('<a href="' + receipt + '">Save</a>');
    await clickWithMutationCapability(capability, page.getByRole("link", { name: "Save" }), 5000);
    assert.equal(page.url(), receipt);
    assert.equal(await page.locator("output").textContent(), "saved");
    assert.equal(requests, 1);
  }`);
});

it("rounds the browser timestamp toward the earlier millisecond", async () => {
  await runClickProbe(`async ({ clickWithMutationCapability, mintMutationCapability, PositiveIntSchema, FingerprintSchema, assert }) => {
    const budget = 200;
    const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => budget);
    const stop = new Error("guard deadline observed");
    const handle = {
      evaluate: async () => 1000.9,
      async evaluateHandle(_guard, expiresAt) {
        assert.equal(expiresAt, 1000 + budget - 1);
        throw stop;
      },
    };
    await assert.rejects(clickWithMutationCapability(capability, handle), error => error === stop);
  }`);
});
