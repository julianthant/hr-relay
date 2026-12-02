import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { stageFastDuoExtension } from "../../src/backend/runtime/browser/fast-duo-extension.js";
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
const checkoutProbeTimeoutMs = 60_000;
const checkoutChecks = ["Fast Duo files", "full Chromium launch", "sign-in route", "full Chromium shutdown"] as const;

class ProductionSmokeError extends Error {
  constructor(readonly check: string) {
    super(`Production dashboard smoke failed at ${check}.`);
    this.name = "ProductionSmokeError";
  }
}

async function probe<T>(check: string, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw error instanceof ProductionSmokeError ? error : new ProductionSmokeError(check); }
}

function checkFastDuoFiles(checkout: string): void {
  const source = join(checkout, "fast-duo");
  const directory = mkdtempSync(join(tmpdir(), "relay-release-duo-"));
  try {
    stageFastDuoExtension(source, join(directory, "workflow"), "workflow");
    stageFastDuoExtension(source, join(directory, "enrollment"), PROFILE_ENROLLMENT_EXTENSION_MODE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Runs inside the release checkout, so its own stager, Playwright and Chromium are the ones probed. */
export async function probeCheckoutBrowser(checkout: string, origin: string): Promise<void> {
  await probe("Fast Duo files", () => checkFastDuoFiles(checkout));
  const browser = await probe("full Chromium launch", () => chromium.launch({ channel: "chromium", headless: true, timeout: browserTimeoutMs }));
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
}

function runCheckoutProbe(checkout: string, origin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(join(checkout, "node_modules", ".bin", "tsx"), [join(checkout, "scripts", "release", "production-smoke.ts"), origin],
      { cwd: checkout, encoding: "utf8", timeout: checkoutProbeTimeoutMs }, (error, stdout) => {
        if (error === null && stdout === "passed\n") {
          resolve();
          return;
        }
        reject(new ProductionSmokeError(checkoutChecks.find(check => stdout === `failed: ${check}\n`) ?? "release checkout probe"));
      });
  });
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
    await probe("release checkout probe", () => runCheckoutProbe(checkout, origin));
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

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const origin = process.argv[2];
  try {
    if (origin === undefined) throw new ProductionSmokeError("release checkout probe");
    await probeCheckoutBrowser(process.cwd(), origin);
    process.stdout.write("passed\n");
  } catch (error) {
    process.stdout.write(error instanceof ProductionSmokeError ? `failed: ${error.check}\n` : "failed\n");
    process.exitCode = 1;
  }
}
