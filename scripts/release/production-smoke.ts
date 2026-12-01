import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserType } from "playwright";
import type { stageFastDuoExtension } from "../../src/backend/runtime/browser/fast-duo-extension.js";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../src/models/config/duo-credential-store.js";
import { PROFILE_ONBOARDING_ROUTE_KEY } from "../../src/models/profiles/public-profile.js";

export interface ProductionReleaseTarget {
  tag: string;
  commit: string;
}

interface ProductionSmokeInput {
  checkout: string;
  origin: string;
  target: ProductionReleaseTarget;
  waitForSignedOut: () => Promise<string>;
  assertListener: (pid: string) => void;
  git: (...args: string[]) => string;
  stop: () => Promise<void>;
}

const browserTimeoutMs = 10_000;

class ProductionSmokeError extends Error {
  constructor(check: string) {
    super(`Production dashboard smoke failed at ${check}.`);
    this.name = "ProductionSmokeError";
  }
}

async function probe<T>(check: string, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch { throw new ProductionSmokeError(check); }
}

function isFastDuoStager(value: unknown): value is { stageFastDuoExtension: typeof stageFastDuoExtension } {
  return typeof value === "object" && value !== null && "stageFastDuoExtension" in value && typeof value.stageFastDuoExtension === "function";
}

function isPlaywright(value: unknown): value is { chromium: Pick<BrowserType, "launch"> } {
  return typeof value === "object" && value !== null && "chromium" in value
    && typeof value.chromium === "object" && value.chromium !== null
    && "launch" in value.chromium && typeof value.chromium.launch === "function";
}

async function checkFastDuoFiles(checkout: string): Promise<void> {
  const stager: unknown = await import(pathToFileURL(join(checkout, "src/backend/runtime/browser/fast-duo-extension.ts")).href);
  if (!isFastDuoStager(stager)) throw new Error("The release checkout has no Fast Duo stager.");
  const source = join(checkout, "fast-duo");
  const directory = mkdtempSync(join(tmpdir(), "relay-release-duo-"));
  try {
    stager.stageFastDuoExtension(source, join(directory, "workflow"), "workflow");
    stager.stageFastDuoExtension(source, join(directory, "enrollment"), PROFILE_ENROLLMENT_EXTENSION_MODE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function probeUpdater(): string {
  return "no updater in this build";
}

export async function probeProductionDashboard(input: ProductionSmokeInput, report: (message: string) => void): Promise<void> {
  const { assertListener, checkout, git, origin, target, waitForSignedOut, stop } = input;
  let updater: string;
  try {
    const pid = await probe("signed-out startup", waitForSignedOut);
    await probe("release checkout", () => {
      if (git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD"
        || git("rev-parse", "HEAD") !== target.commit
        || git("rev-parse", `refs/tags/${target.tag}^{commit}`) !== target.commit) {
        throw new Error("Production HEAD must be detached at the verified release tag.");
      }
    });
    await probe("Fast Duo files", () => checkFastDuoFiles(checkout));
    const browser = await probe("full Chromium launch", () => {
      const playwright: unknown = createRequire(join(checkout, "package.json"))("playwright");
      if (!isPlaywright(playwright)) throw new Error("The release checkout has no Playwright.");
      return playwright.chromium.launch({ channel: "chromium", headless: true, timeout: browserTimeoutMs });
    });
    try {
      await probe("sign-in route", async () => {
        const context = await browser.newContext({ serviceWorkers: "block" });
        await context.route("**/*", route => {
          const request = route.request();
          return request.method() === "GET" && new URL(request.url()).origin === origin ? route.continue() : route.abort();
        });
        const page = await context.newPage();
        const signIn = `${origin}/?${PROFILE_ONBOARDING_ROUTE_KEY}=login`;
        const response = await page.goto(signIn, { timeout: browserTimeoutMs });
        if (!response?.ok() || response.url() !== signIn) throw new Error("The sign-in route was unavailable.");
        await page.getByRole("heading", { name: "Log in to Relay", exact: true }).waitFor({ state: "visible", timeout: browserTimeoutMs });
      });
    } finally {
      await probe("full Chromium shutdown", () => browser.close());
    }
    await probe("spawned listener", () => assertListener(pid));
    updater = await probe("updater", probeUpdater);
  } catch (error) {
    try { await stop(); }
    catch {
      const verdict = error instanceof ProductionSmokeError ? error.message : "Production dashboard smoke failed.";
      throw new Error(`${verdict} Dashboard shutdown could not be confirmed.`);
    }
    throw error;
  }
  report(`Production dashboard smoke passed (${updater}).`);
}
