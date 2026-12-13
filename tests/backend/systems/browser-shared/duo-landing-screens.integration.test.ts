import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { PlaywrightWorkerSessionFactory, type BrowserSessionFactoryOptions } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import { BrowserLandingStallError, BrowserLoginError, DuoTerminalRefusalError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { waitForAuthenticatedLanding } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { registration } from "../../../../src/workflows/emergency-contact-member/index.js";
import { DUO_LOAD_CASES, DUO_LOAD_SCRIPT, DUO_LOAD_SENTINEL } from "../../../support/fixtures/backend/duo-prompt-load.js";
import { createSystemSessionTestWorld } from "../../../support/helpers/backend/system-session-world.js";
import { createBrowserSessionFactoryFixtures, ucpathSessionFactoryInput } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { fixtureDuoCeremonyGate } from "../../../support/helpers/duo-ceremony-fixtures.js";

const { contextFor, CONFIG } = createSystemSessionTestWorld();
const DUO = "https://fixture.duosecurity.com/frame/v4/auth/prompt";
const APP = "https://application.example.invalid/home";
const TRUST = `<h1>Is this your device?</h1><button id="trust-browser-button" onclick="location.href='${APP}'">Yes, this is my device</button>`
  + "<button id=\"dont-trust-browser-button\">No, other people use this device</button>";
const OPTIONS = `<a href="#" onclick="document.getElementById('methods').hidden=false">Other options</a>`
  + `<div id="methods" hidden><button onclick="location.href='${APP}'">Duo Push</button></div>`;
const SECURITY_KEY = `<h1>Use your security key</h1>${OPTIONS}`;
const PUSH_SENT = `<h1>Use your security key</h1><p>Sent a request to your device</p>${OPTIONS}`;
const clock = manualClock(new Date("2026-10-17T09:00:00Z"));
const worker = createBrowserSessionFactoryFixtures(clock, "00000000-0000-4000-8000-000000000001",
  { schedule: () => ({ cancel: () => undefined }) });

class DuoLoadFactory extends PlaywrightWorkerSessionFactory {
  constructor(options: BrowserSessionFactoryOptions) {
    assert.equal(registration.duoLoadDiagnostics, true);
    super({ ...options, duoLoadDiagnosticWorkflows: [registration.definition.id] });
  }
}

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: "chromium", headless: true }); });
afterAll(async () => { await browser?.close(); });

async function landing(body: string, duoWebAuthn: boolean) {
  const browserContext = await browser.newContext();
  await browserContext.route("**/*", route => route.fulfill({ contentType: "text/html",
    body: route.request().url() === APP ? "<main>Application</main>" : body }));
  const page = await browserContext.newPage();
  await page.goto(DUO);
  const { context } = await contextFor({ url: "about:blank" });
  const config = { ...CONFIG, features: { ...CONFIG.features, duoWebAuthn } };
  const settled = await context.duoCeremony.withCeremony(token => waitForAuthenticatedLanding(
    "ucpath", { ...context, config, page }, token, { landed: url => url === APP, timeoutMs: 3_000 },
  )).then(() => undefined, (error: unknown) => error);
  return { settled, url: page.url(), close: () => browserContext.close() };
}

it.each([true, false])("accepts Duo's post-approval device trust screen and lands (Fast Duo %s)", async duoWebAuthn => {
  const run = await landing(TRUST, duoWebAuthn);
  try {
    assert.equal(run.settled, undefined);
    assert.equal(run.url, APP);
  } finally { await run.close(); }
});

it.each([
  { duoWebAuthn: true, kind: "a fresh-profile WebAuthn refusal" },
  { duoWebAuthn: false, kind: "a terminal manual Duo refusal" },
])("classifies Duo's canceled or timed out page (Fast Duo $duoWebAuthn) as $kind", async ({ duoWebAuthn }) => {
  const run = await landing("<p>Login request was canceled or timed out</p>", duoWebAuthn);
  try {
    assert.ok(run.settled instanceof BrowserLoginError);
    assert.equal(run.settled.code, "DUO_TERMINAL_REFUSAL");
    assert.equal(run.settled instanceof DuoTerminalRefusalError, duoWebAuthn);
  } finally { await run.close(); }
});

it("chooses Duo Push from the security-key screen under manual Duo and lands", async () => {
  const run = await landing(SECURITY_KEY, false);
  try {
    assert.equal(run.settled, undefined);
    assert.equal(run.url, APP);
  } finally { await run.close(); }
});

it.each([
  { body: SECURITY_KEY, duoWebAuthn: true, case: "under Fast Duo" },
  { body: PUSH_SENT, duoWebAuthn: false, case: "when a push is already pending" },
])("leaves the Duo method alone $case", async ({ body, duoWebAuthn }) => {
  const run = await landing(body, duoWebAuthn);
  try {
    assert.ok(run.settled instanceof Error);
    assert.equal(run.url, DUO);
  } finally { await run.close(); }
});

it("records Duo's visible screen with digits masked when the Duo prompt stalls", async () => {
  const run = await landing(`<h1>Use your security key</h1><button>Duo Push to iOS (XXX-XXX-1234)</button>`, true);
  try {
    assert.ok(run.settled instanceof BrowserLandingStallError);
    assert.equal(run.settled.code, "DUO_PROMPT_STALLED");
    const screen = run.settled.cause;
    assert.ok(screen instanceof Error && screen.name === "DuoLandingScreen");
    assert.equal(screen.message, "Duo screen: screen: security-key prompt | Use your security key | Duo Push to iOS (XXX-XXX-####)");
    assert.equal(/\d/u.test(screen.message), false);
  } finally { await run.close(); }
});

it.each([
  { body: "<h1>Check for a Duo Push</h1><p>Pushed a login request to your device.</p>", kind: "push sent" },
  { body: "<h1>Other options</h1><button>Duo Push</button><button>Security key</button>", kind: "method list" },
  { body: "<h1>Is this your device?</h1><button>No, other people use this device</button>", kind: "device trust" },
  { body: "<h1>Loading</h1>", kind: "unrecognized" },
])("names the stalled Duo screen as $kind", async ({ body, kind }) => {
  const run = await landing(body, true);
  try {
    assert.ok(run.settled instanceof BrowserLandingStallError);
    const screen = run.settled.cause;
    assert.ok(screen instanceof Error && screen.name === "DuoLandingScreen");
    assert.ok(screen.message.startsWith(`Duo screen: screen: ${kind} |`), screen.message);
  } finally { await run.close(); }
});

const LETTERS = "ABCDEFGHIJKLMN".split("");
const MANY_LINES = LETTERS.map(letter => `<p>Line ${letter}</p>`).join("");

it.each([
  { body: "<div><p>Something went wrong.</p><p>Reference 12345</p></div>", expected: "unrecognized | Something went wrong. | Reference #####" },
  { body: "<div></div>", expected: "unrecognized | body: blank" },
  { body: "<iframe srcdoc=\"<p>Framed prompt</p>\"></iframe>", expected: "unrecognized | body: blank | frames: 1" },
  { body: MANY_LINES, expected: `unrecognized | ${LETTERS.slice(0, 12).map(letter => `Line ${letter}`).join(" | ")}` },
])("records the stalled Duo page's visible body text: $expected", async ({ body, expected }) => {
  const run = await landing(body, true);
  try {
    assert.ok(run.settled instanceof BrowserLandingStallError);
    const screen = run.settled.cause;
    assert.ok(screen instanceof Error && screen.name === "DuoLandingScreen");
    assert.equal(screen.message, `Duo screen: screen: ${expected}`);
  } finally { await run.close(); }
});

it.each([
  ...DUO_LOAD_CASES.map(entry => ({ ...entry, workflowId: registration.definition.id })),
  { ...DUO_LOAD_CASES[0], kind: "HTTP error outside the opted-in workflow", workflowId: "person-lookup", expected: undefined },
])("scopes the Duo load summary for $kind", async ({ body, status, expected, workflowId }) => {
  const browserContext = await browser.newContext();
  const input = { ...ucpathSessionFactoryInput(clock), workflowId: WorkflowIdSchema.parse(workflowId) };
  const gate = await fixtureDuoCeremonyGate("ucpath", input.workerId, clock);
  let ceremonies = 0;
  try {
    await browserContext.route("**/*", route => {
      if (route.request().url() === DUO_LOAD_SCRIPT) {
        return status === 0 ? route.abort("connectionfailed") : route.fulfill({ status, body: DUO_LOAD_SENTINEL });
      }
      return route.request().url() === DUO ? route.fulfill({ contentType: "text/html", body }) : route.abort();
    });
    await worker.withTempRuntime(async ({ config, root }) => {
      const harness = { ...worker.fakeLauncher(), launcher: {
        launch: async (launch: { profileDirectory: string }) => {
          mkdirSync(launch.profileDirectory, { recursive: true, mode: 0o700 });
          return browserContext;
        },
      } };
      const binding = worker.recordingBindings().ucpath;
      assert.ok(binding);
      const resource = await worker.factoryFor({ ...config, paths: { ...config.paths, browserProfileRoot: join(root, "profiles") } },
        harness, { ucpath: { ...binding, login: async context => {
          await context.duoCeremony.withCeremony(async token => {
            ceremonies += 1;
            await context.page.goto(DUO, { waitUntil: "load" });
            await waitForAuthenticatedLanding("ucpath", context, token, { landed: url => url === APP, timeoutMs: 3_000 });
          });
          return "logged-in";
        } } }, undefined, undefined, DuoLoadFactory).open({ ...input, duoCeremony: gate });
      try {
        await assert.rejects(resource.authentication.authenticate("ucpath", {}), (error: unknown) => {
          assert.ok(error instanceof BrowserLandingStallError);
          assert.equal(error.code, "DUO_PROMPT_STALLED");
          assert.ok(error.cause instanceof Error);
          assert.equal(error.cause.stack?.includes(DUO_LOAD_SENTINEL), false);
          if (expected !== undefined) assert.equal(error.cause.message, expected);
          const screen: unknown = expected === undefined ? error.cause : error.cause.cause;
          assert.ok(screen instanceof Error);
          assert.equal(screen.message, "Duo screen: screen: unrecognized | Secured by Duo");
          assert.ok(screen.cause instanceof Error);
          return true;
        });
        assert.equal(ceremonies, 1);
      } finally { await resource.close({ reason: "worker-stop" }); }
    });
  } finally { gate.dispose(); await browserContext.close(); }
});
