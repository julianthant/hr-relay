import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";

it.each(["locator", "element handle"])("dispatches one Save click through the development loader using %s", async entry => {
  const script = `
    import assert from "node:assert/strict";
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
        const target = ${JSON.stringify(entry)} === "locator" ? locator : await locator.elementHandle();
        await clickWithMutationCapability(capability, target, 5000);
        assert.equal(await locator.getAttribute("data-clicks"), "1");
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
        const [result] = await once(output, "line", { signal });
        expect(result).toBe("clicked");
      } finally {
        output.close();
      }
    },
  });
  await owned.stop();
});
