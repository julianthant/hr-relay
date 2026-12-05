import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";
import { BrowserLandingStallError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { crmLoginRecipe } from "../../../../src/backend/systems/crm/session.js";
import { i9LoginRecipe } from "../../../../src/backend/systems/i9/login.js";
import { kualiLoginRecipe } from "../../../../src/backend/systems/kuali/session.js";
import { newKronosLoginRecipe } from "../../../../src/backend/systems/new-kronos/session.js";
import { onbaseLoginRecipe } from "../../../../src/backend/systems/onbase/login.js";
import { ucpathLoginRecipe } from "../../../../src/backend/systems/ucpath/session.js";
import { resolveSystemLoginUrl } from "../../../../src/models/config/instance.js";
import { createSystemSessionTestWorld } from "../../../support/helpers/backend/system-session-world.js";
import { LISTED_SSO } from "../../../support/fixtures/sign-in-refusal-probes.js";

// An existing SSO session can send a second system straight to Duo; no credential may be read or posted.
const { contextFor } = createSystemSessionTestWorld();
const SSO = LISTED_SSO;

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: "chromium", headless: true }); });
afterAll(async () => { await browser?.close(); });

async function guardedContext() {
  const context = await browser.newContext();
  await installNativeSsoGuard(context);
  return context;
}

const DUO_PROMPT = "https://api-fixture.duosecurity.com/frame/v4/auth/prompt";
for (const [system, recipe, link] of [
  ["crm", crmLoginRecipe, undefined], ["kuali", kualiLoginRecipe, undefined], ["new-kronos", newKronosLoginRecipe, undefined],
  ["ucpath", ucpathLoginRecipe, "Log in to UCPath"], ["i9", i9LoginRecipe, "Tracker I-9 Complete Application"],
  ["onbase", onbaseLoginRecipe, undefined],
] as const) {
  it(`${system} goes straight to Duo clearance without credentials when an SSO session skips the form`, async () => {
    const browserContext = await guardedContext();
    try {
      const page = await browserContext.newPage();
      const { context } = await contextFor({ url: "about:blank" }, undefined, system);
      const config = { ...context.config,
        timeouts: { ...context.config.timeouts, navigationMs: 1000, duoApprovalSeconds: 1, duoApprovalCrmSeconds: 1 },
        urls: { ...context.config.urls, kuali: { prod: { entry: SSO } }, newKronos: { prod: { entry: SSO } } } };
      const entry = new URL(resolveSystemLoginUrl(config, system, "prod", "fixture")).href;
      let credentialReads = 0, posts = 0, prompts = 0;
      await browserContext.route("**/*", async route => {
        const url = route.request().url();
        if (route.request().method() === "POST") { posts++; await route.abort(); return; }
        if (url === DUO_PROMPT) { prompts++; await route.fulfill({ contentType: "text/html", body: "<main>Duo prompt</main>" }); return; }
        if (url === entry || url === SSO) {
          await route.fulfill({ contentType: "text/html", body: link === undefined || url === SSO
            ? `<meta http-equiv="refresh" content="0; url=${DUO_PROMPT}">` : `<a href="${SSO}">${link}</a>` });
          return;
        }
        await route.abort();
      });
      const signing = recipe({ ...context, page, config,
        get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
      await assert.rejects(signing, error => error instanceof BrowserLandingStallError && error.step === "duo-clearance");
      assert.ok(prompts > 0);
      assert.equal(credentialReads, 0);
      assert.equal(posts, 0);
    } finally { await browserContext.close(); }
  });
}

it("signs in to Kuali through a Duo-first redirect without reading credentials", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const application = new URL("/app/fixture", context.config.urls.kuali.prod.entry).href;
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 1000, duoApprovalSeconds: 5 },
      urls: { ...context.config.urls, kuali: { prod: { entry: SSO } } } };
    let credentialReads = 0;
    await browserContext.route("**/*", route => {
      const url = route.request().url();
      if (url === SSO) return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0; url=${DUO_PROMPT}">` });
      if (url === DUO_PROMPT) return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="1; url=${application}">` });
      if (url === application) return route.fulfill({ contentType: "text/html", body: '<div role="menubar"></div>' });
      return route.abort();
    });
    const result = await kualiLoginRecipe({ ...context, page, config,
      get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
    assert.equal(result, "logged-in");
    assert.equal(credentialReads, 0);
    assert.equal(evidence()[0]?.url, application);
  } finally { await browserContext.close(); }
});
