import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test as base, type Page, type TestInfo } from "@playwright/test";
import { MOCK_DIST_DIR } from "../served-fixtures/bundle.js";
import { scenarioResumeProof, startScenarioServer, type PreviewScenario } from "../served-fixtures/scenario-server.js";
import { startSeededServer, type SeededServer } from "../served-fixtures/seeded-bff.js";
import { DashboardPage } from "./dashboard-page.js";

export interface PageFailures {
  /** Declares a failure the test expects; the reason says why the state under test produces it. */
  allow(pattern: RegExp, reason: string): void;
}

/** Choosing a workflow saves it as a preference; the seeded backend wires no settings executor and answers 500. */
export const SEEDED_PREFERENCE_WRITE = /^(?:http 500: POST |console: Failed to load resource: the server responded with a status of 500 \(Internal Server Error\) )http:\/\/127\.0\.0\.1:\d+\/api\/v1\/commands$/u;

/** Records unexpected console errors, page errors, failed requests and HTTP errors. */
export function watchPageDiagnostics(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", message => { if (message.type() === "error") seen.push(`console: ${message.text()} ${message.location().url}`); });
  page.on("pageerror", error => seen.push(`pageerror: ${error.message}`));
  page.on("requestfailed", request => {
    const reason = request.failure()?.errorText ?? "";
    // Chromium reports reads cancelled by navigation or teardown as ERR_ABORTED.
    if (reason === "net::ERR_ABORTED" && !request.isNavigationRequest() && ["GET", "HEAD"].includes(request.method())) return;
    seen.push(`requestfailed: ${request.url()} ${reason}`);
  });
  page.on("response", response => {
    if (response.status() >= 400) seen.push(`http ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
  return seen;
}

/** `live-lifecycle` is the hand-built world whose runs the drive helpers move; the others are the preview seed scenarios. */
type SmokeScenario = "live-lifecycle" | PreviewScenario;

// The dashboard stores its resume proof under this key; a scenario server issues the proof for its own origin.
const RESUME_PROOF_KEY = "relay.profile.resume";

// CI uploads this folder, so a failed spec keeps its last frame and a passing one saves none.
async function saveFailureFrame(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) return;
  const folder = join(import.meta.dirname, "../../../../smoke/.output/states");
  await mkdir(folder, { recursive: true });
  await page.screenshot({ path: join(folder, `failed-${testInfo.project.name}-${testInfo.testId}.png`) });
}

interface TestFixtures {
  scenario: SmokeScenario;
  failures: PageFailures;
  dashboard: DashboardPage;
  seeded: SeededServer;
  failureScreenshot: undefined;
}

export const test = base.extend<TestFixtures>({
  scenario: ["live-lifecycle", { option: true }],
  seeded: async ({ scenario, page }, use, testInfo) => {
    const server = scenario === "live-lifecycle"
      ? await startSeededServer({ distDir: MOCK_DIST_DIR, bundle: { proof: "working-tree" }, productApp: true })
      : await startScenarioServer(scenario);
    try {
      await use(server);
    } finally {
      // The real backend ends its streams when it stops; the page must be gone first so no read fails against a stopped server.
      if (scenario !== "live-lifecycle") {
        await saveFailureFrame(page, testInfo);
        await page.close();
      }
      await server.close();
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
    const proof = scenarioResumeProof(seeded);
    if (proof !== undefined) await page.addInitScript(([key, value]) => { window.localStorage.setItem(key, value); }, [RESUME_PROOF_KEY, proof] as const);
    await use(new DashboardPage(page, seeded));
  },
});

export { expect };
