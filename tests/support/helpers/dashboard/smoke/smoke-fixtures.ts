import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test as base, type Locator, type Page, type TestInfo } from "@playwright/test";
import { readDashboardBuildStamp } from "../../../../../src/backend/app/composition/dashboard/build-identity.js";
import { DASHBOARD_BUILD_STAMP_META } from "../../../../../src/models/dashboard/environment.js";
import { MOCK_DIST_DIR, MOCK_REPO_ROOT } from "../served-fixtures/bundle.js";
import { startScenarioServer, type PreviewScenario } from "../served-fixtures/scenario-server.js";
import { startSeededServer, type SeededServer } from "../served-fixtures/seeded-bff.js";
import { closeScenario } from "./close-scenario.js";
import { DashboardPage } from "./dashboard-page.js";

export interface PageFailures {
  allow(pattern: RegExp, reason: string): void;
}

export const SEEDED_PREFERENCE_WRITE = /^(?:http 500: POST |console: Failed to load resource: the server responded with a status of 500 \(Internal Server Error\) )http:\/\/127\.0\.0\.1:\d+\/api\/v1\/commands$/u;

export function watchPageDiagnostics(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", message => { if (message.type() === "error") seen.push(`console: ${message.text()} ${message.location().url}`); });
  page.on("pageerror", error => seen.push(`pageerror: ${error.message}`));
  page.on("requestfailed", request => {
    const reason = request.failure()?.errorText ?? "";
    if (reason === "net::ERR_ABORTED" && !request.isNavigationRequest() && ["GET", "HEAD"].includes(request.method())) return;
    seen.push(`requestfailed: ${request.url()} ${reason}`);
  });
  page.on("response", response => {
    if (response.status() >= 400) seen.push(`http ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
  return seen;
}

export async function showLogs(runPanel: Locator): Promise<void> {
  const logs = runPanel.getByRole("region", { name: "Run logs" });
  const open = runPanel.getByRole("button", { name: "View logs", exact: true });
  await expect(logs.or(open).first()).toBeVisible();
  if (await open.isVisible()) await open.press("Enter");
  await expect(logs).toBeVisible();
}

type SmokeScenario = "live-lifecycle" | PreviewScenario;

async function saveFailureFrame(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) return;
  const folder = join(import.meta.dirname, "../../../../smoke/.output/states");
  await mkdir(folder, { recursive: true });
  await page.screenshot({ path: join(folder, `failed-${testInfo.project.name}-${testInfo.testId}.png`) });
}

interface TestFixtures {
  scenario: SmokeScenario;
  omitFailureEvent: boolean;
  failures: PageFailures;
  dashboard: DashboardPage;
  seeded: SeededServer;
  failureScreenshot: undefined;
}

const smokeStamp = JSON.stringify(readDashboardBuildStamp(MOCK_REPO_ROOT, "smoke"));

export const test = base.extend<TestFixtures>({
  context: async ({ context }, use) => {
    await context.addInitScript(({ name, stamp }) => {
      document.addEventListener("readystatechange", () => {
        if (document.readyState === "interactive") {
          document.querySelector(`meta[name="${name}"]`)?.setAttribute("content", stamp);
        }
      });
    }, { name: DASHBOARD_BUILD_STAMP_META, stamp: smokeStamp });
    await use(context);
  },
  scenario: ["live-lifecycle", { option: true }],
  omitFailureEvent: [false, { option: true }],
  seeded: async ({ scenario, omitFailureEvent, page }, use, testInfo) => {
    const server = scenario === "live-lifecycle"
      ? await startSeededServer({ distDir: MOCK_DIST_DIR, bundle: { proof: "working-tree" }, productApp: true, omitFailureEvent })
      : await startScenarioServer(scenario);
    try {
      await use(server);
    } finally {
      if (scenario !== "live-lifecycle") {
        await saveFailureFrame(page, testInfo);
        await closeScenario(page, server);
      } else {
        await server.close();
      }
    }
  },
  failures: [async ({ page }, use) => {
    const seen = watchPageDiagnostics(page);
    const allowed: RegExp[] = [];
    await use({
      allow: pattern => { allowed.push(pattern); },
    });
    expect(seen.filter(entry => !allowed.some(pattern => pattern.test(entry))), "unexpected page diagnostics").toEqual([]);
  }, { auto: true }],
  failureScreenshot: [async ({ page }, use, testInfo) => {
    await use(undefined);
    await saveFailureFrame(page, testInfo);
  }, { auto: true }],
  dashboard: async ({ page, seeded }, use) => {
    await use(new DashboardPage(page, seeded));
  },
});

export { expect };
