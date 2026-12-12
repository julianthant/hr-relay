import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll } from "vitest";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { html, readCapturePng } from "../../../support/helpers/browser/full-page-capture.js";
import { fixtureDuoCeremonyGate } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { PlaywrightWorkerSessionFactory, type BrowserSessionFactoryOptions } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import type { WorkerBrowserResource } from "../../../../src/workflow-kit/session.js";

const clock = manualClock(new Date("2026-10-17T09:00:00Z"));
const workerId = WorkerIdSchema.parse("person-lookup-worker-1");
const fixtures = createBrowserSessionFactoryFixtures(clock, "00000000-0000-4000-8000-000000000001", { schedule: () => ({ cancel: () => undefined }) });

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

export async function withPage(body: string, check: (page: Page, resource: WorkerBrowserResource, retries: readonly string[]) => Promise<void>, authenticated = true) {
  await fixtures.withTempRuntime(async ({ config, root }) => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    await page.setContent(html(body));
    const harness = { ...fixtures.fakeLauncher(), launcher: {
      launch: async (input: { profileDirectory: string }) => { mkdirSync(input.profileDirectory, { recursive: true, mode: 0o700 }); return context; },
    } };
    const retries: string[] = [];
    class ObservedFactory extends PlaywrightWorkerSessionFactory {
      constructor(options: BrowserSessionFactoryOptions) {
        super({ ...options, onDebug: (_worker, event) => {
          if (event.reason === "capture-band-retry" && event.message !== undefined) retries.push(event.message);
        } });
      }
    }
    const factory = fixtures.factoryFor(
      { ...config, paths: { ...config.paths, browserProfileRoot: join(root, "profiles") } },
      harness, fixtures.recordingBindings({ verify: fixtures.verifierFor({ authenticated }).verify }), undefined, undefined, ObservedFactory,
    );
    const resource = await factory.open({ workerId, workflowId: WorkflowIdSchema.parse("person-lookup"), system: "ucpath", instance: "prod", configFingerprint: FingerprintSchema.parse("ab".repeat(32)), acceptDownloads: false, exclusive: false, signal: new AbortController().signal, duoCeremony: await fixtureDuoCeremonyGate("ucpath", workerId, clock) });
    try { await check(page, resource, retries); }
    finally { await resource.close({ reason: "worker-stop" }); }
  });
}

export async function image(resource: WorkerBrowserResource) {
  const evidence = await resource.screenshot?.();
  assert.equal(evidence?.state, "available");
  assert.ok(evidence?.state === "available");
  return readCapturePng(evidence);
}
