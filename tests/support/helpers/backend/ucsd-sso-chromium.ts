import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll } from "vitest";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";

async function guardedContext(browser: Browser) {
  const context = await browser.newContext();
  await installNativeSsoGuard(context);
  return context;
}

export function useSsoChromium() {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ channel: "chromium", headless: true }); });
  afterAll(async () => { await browser?.close(); });
  return {
    newContext: () => browser.newContext(),
    guardedContext: () => guardedContext(browser),
  };
}
