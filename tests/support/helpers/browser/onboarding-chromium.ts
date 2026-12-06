import { stageFastDuoExtension } from "../../../../src/backend/runtime/browser/fast-duo-extension.js";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../../src/models/config/duo-credential-store.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright";

export async function warmOnboardingChromium(): Promise<void> {
  const profileDirectory = realpathSync(mkdtempSync(join(tmpdir(), "onboarding-warm-")));
  const extensionDirectory = join(profileDirectory, "relay-extension");
  let owned: OwnedBrowserProcess | undefined;
  let context: BrowserContext | undefined;
  try {
    stageFastDuoExtension(realpathSync("fast-duo"), extensionDirectory, PROFILE_ENROLLMENT_EXTENSION_MODE);
    context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory, extensionDirectory, headless: true, acceptDownloads: false,
      downloadsPath: profileDirectory, viewport: null, timeoutMs: 15_000, ownedProcess: process => { owned = process; },
    });
    assert.ok(owned);
    const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
      ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
    assert.ok(worker);
  } finally {
    await owned?.stop(5000, context === undefined ? undefined : true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
}
