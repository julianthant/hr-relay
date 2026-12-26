import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { content, html, pixel, readCapturePng } from "../../../support/helpers/browser/full-page-capture.js";
import { fixtureDuoCeremonyGate } from "../../../support/helpers/duo-ceremony-fixtures.js";
import type { AuthenticatedApplicationVerifier } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import type { WorkerBrowserResource } from "../../../../src/workflow-kit/session.js";
import { BROWSER_SYSTEM_BINDINGS } from "../../../../src/backend/runtime/browser/system-bindings.js";
import { NewKronosTimecardDriverSchema } from "../../../../src/models/ui/new-kronos-timecard.js";
import { PayRuleTargetSchema } from "../../../../src/models/ui/new-kronos-pay-rule.js";
import { peopleEditor, searchForPeople } from "../../../support/fixtures/new-kronos-people.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-12-06T09:00:00.000Z"));
const WORKER_ID = WorkerIdSchema.parse("person-lookup-worker-1");
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const fixtures = createBrowserSessionFactoryFixtures(CLOCK, SESSION_ID, { schedule: () => ({ cancel: () => undefined }) });

type FinalProof = "authenticated" | "unauthenticated" | "throws";
type CaptureEvent = "proof-start" | "proof-end" | "read-start" | "read-end";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function captureWith(finalProof: FinalProof) {
  let result: Readonly<{ screenshot: unknown; events: readonly CaptureEvent[]; observerLeft: unknown }> | undefined;
  await fixtures.withTempRuntime(async ({ config, root }) => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    await page.setContent(html(content));
    const events: CaptureEvent[] = [];
    const takeImage = page.screenshot.bind(page);
    page.screenshot = async options => {
      events.push("read-start");
      try { return await takeImage(options); } finally { events.push("read-end"); }
    };
    const authenticated = fixtures.verifierFor().verify, refused = fixtures.verifierFor({ authenticated: false }).verify;
    let proofs = 0;
    const verify: AuthenticatedApplicationVerifier = async verification => {
      proofs += 1;
      events.push("proof-start");
      try {
        if (proofs === 1 || finalProof === "authenticated") return await authenticated(verification);
        if (finalProof === "throws") throw new Error("fixture final proof failure");
        return await refused(verification);
      } finally { events.push("proof-end"); }
    };
    const harness = { ...fixtures.fakeLauncher(), launcher: {
      launch: async (input: { profileDirectory: string }) => { mkdirSync(input.profileDirectory, { recursive: true, mode: 0o700 }); return context; },
    } };
    const factory = fixtures.factoryFor({ ...config, paths: { ...config.paths, browserProfileRoot: join(root, "profiles") } },
      harness, fixtures.recordingBindings({ verify }));
    const resource = await factory.open({
      workerId: WORKER_ID, workflowId: WorkflowIdSchema.parse("person-lookup"), system: "ucpath", instance: "prod",
      configFingerprint: FingerprintSchema.parse("ab".repeat(32)), acceptDownloads: false, exclusive: false,
      signal: new AbortController().signal, duoCeremony: await fixtureDuoCeremonyGate("ucpath", WORKER_ID, CLOCK),
    });
    try {
      const screenshot = await resource.screenshot?.();
      const observerLeft = await page.evaluate(() => ({ watch: "__relaySsnWatch" in window, masks: document.querySelectorAll("[data-relay-capture-mask]").length }));
      result = { screenshot, events: [...events], observerLeft };
    } finally { await resource.close({ reason: "worker-stop" }); }
  });
  assert.ok(result);
  return result;
}

function assertProofsBracketReads(events: readonly CaptureEvent[]): void {
  assert.deepEqual(events.slice(0, 2), ["proof-start", "proof-end"]);
  assert.equal(events.filter(event => event === "proof-start").length, 2);
  assert.ok(events.filter(event => event === "read-start").length > 1, events.join(","));
  assert.ok(events.lastIndexOf("proof-start") > events.lastIndexOf("read-end"), events.join(","));
  assert.ok(events.indexOf("read-start") > events.indexOf("proof-end"), events.join(","));
  assert.equal(events.at(-1), "proof-end");
  const reads = events.slice(2, -2);
  assert.deepEqual(events.slice(-2), ["proof-start", "proof-end"]);
  assert.equal(reads.filter(event => event === "read-start").length, reads.filter(event => event === "read-end").length, events.join(","));
  assert.deepEqual(reads, reads.map((_, index) => (index % 2 === 0 ? "read-start" : "read-end")), events.join(","));
}

const identity = { pageVersion: 1, sessionId: SESSION_ID, observedAt: CLOCK.now().toISOString() };

describe("worker screenshot capture policy", () => {
  it("returns verified multi-band bytes only between a settled sign-in proof and a final one", async () => {
    const { screenshot, events, observerLeft } = await captureWith("authenticated");
    assert.ok(typeof screenshot === "object" && screenshot !== null && "state" in screenshot && screenshot.state === "available");
    assert.ok("bytes" in screenshot && screenshot.bytes instanceof Uint8Array && "width" in screenshot && "height" in screenshot);
    assert.ok(typeof screenshot.width === "number" && typeof screenshot.height === "number");
    const png = readCapturePng({ bytes: screenshot.bytes, width: screenshot.width, height: screenshot.height });
    assert.equal(png.height, 3000);
    assert.deepEqual([pixel(png, 20, 20), pixel(png, 20, 2980)], [[210, 20, 30], [20, 30, 210]]);
    assertProofsBracketReads(events);
    assert.deepEqual(observerLeft, { watch: false, masks: 0 });
  });

  it.each([
    { finalProof: "unauthenticated", expected: { state: "unavailable", reason: "page-changed", ...identity } },
    { finalProof: "throws", expected: { state: "unavailable", reason: "verification-failed", detail: "final-sign-in-check-error", ...identity } },
  ] as const)("withholds the read image and stops the observer when the final sign-in proof is $finalProof", async ({ finalProof, expected }) => {
    const { screenshot, events, observerLeft } = await captureWith(finalProof);
    assert.deepEqual(screenshot, expected);
    assertProofsBracketReads(events);
    assert.deepEqual(observerLeft, { watch: false, masks: 0 });
  });
});

async function checkSearchMask(page: Page, resource: WorkerBrowserResource) {
  await page.getByRole("button", { name: "Employee Search", exact: true }).click();
  await page.locator("#query").fill("10000001");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const search = await resource.screenshot?.();
  assert.ok(search?.state === "available");
  const image = readCapturePng(search);
  for (const selector of ["#query", "[role=menuitemradio]"]) {
    const control = await page.locator(selector).boundingBox();
    assert.ok(control);
    assert.deepEqual(pixel(image, Math.round(control.x + 4), Math.round(control.y + 4)), [255, 0, 255]);
  }
}

it.each([true, false])("authenticates People captures and masks the employee header, full page = %s", async fullPage => {
  await fixtures.withTempRuntime(async ({ config }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    const origin = new URL(config.urls.newKronos.prod.entry).origin;
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const body = url.pathname === "/wfd/home" ? searchForPeople(fullPage, 1) : peopleEditor("10000001", false);
      return route.fulfill({ contentType: "text/html", body });
    });
    await context.addCookies([{ url: origin, name: "kronosAuthToken", value: "fixture" }]);
    const harness = { ...fixtures.fakeLauncher(), launcher: {
      launch: async (input: { profileDirectory: string }) => {
        mkdirSync(input.profileDirectory, { recursive: true, mode: 0o700 });
        return context;
      },
    } };
    const resource = await fixtures.factoryFor(config, harness, BROWSER_SYSTEM_BINDINGS).open({
      workerId: WORKER_ID, workflowId: WorkflowIdSchema.parse("kronos-pay-rule"), system: "new-kronos", instance: "prod",
      configFingerprint: FingerprintSchema.parse("ab".repeat(32)), acceptDownloads: false, exclusive: false,
      signal: new AbortController().signal, duoCeremony: await fixtureDuoCeremonyGate("new-kronos", WORKER_ID, CLOCK),
    });
    try {
      resource.beginDiagnostics?.();
      await page.goto(origin + "/wfd/home");
      await checkSearchMask(page, resource);
      const driver = NewKronosTimecardDriverSchema.parse(resource.driver);
      await driver.readPayRules(PayRuleTargetSchema.parse({
        emplId: "10000001", currentPayRule: "SX-8-CT-30", newPayRule: "SX-8-OT-30", effectiveDate: "2026-07-01",
      }));
      const editor = fullPage ? page : page.frameLocator("iframe");
      const box = await editor.locator(".empName").boundingBox();
      assert.ok(box);
      const capture = await resource.screenshot?.();
      assert.ok(capture?.state === "available");
      assert.deepEqual(pixel(readCapturePng(capture), Math.round(box.x + 4), Math.round(box.y + 4)), [255, 0, 255]);
      assert.ok(capture.diagnosticAttachments?.length);
      for (const attachment of capture.diagnosticAttachments) {
        assert.doesNotMatch(new TextDecoder().decode(attachment.bytes), /Example, Alex|10000001/u);
      }
    } finally {
      await resource.close({ reason: "worker-stop" });
    }
  });
});
