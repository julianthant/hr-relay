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

it("refuses a Duo landing reached through an unrelated page and reads no credential", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const entry = new URL("/app/fixture-entry", context.config.urls.kuali.prod.entry).href, unrelated = "https://unrelated.fixture.invalid/hop";
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 1000, duoApprovalSeconds: 1 },
      urls: { ...context.config.urls, kuali: { prod: { entry } } } };
    let credentialReads = 0, posts = 0;
    await browserContext.route("**/*", async route => {
      const url = route.request().url();
      if (route.request().method() === "POST") { posts++; await route.abort(); return; }
      if (url === entry) { await route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0; url=${unrelated}">` }); return; }
      if (url === unrelated) { await route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0; url=${DUO_PROMPT}">` }); return; }
      if (url === DUO_PROMPT) { await route.fulfill({ contentType: "text/html", body: "<main>Duo prompt</main>" }); return; }
      await route.abort();
    });
    const signing = kualiLoginRecipe({ ...context, page, config,
      get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
    await assert.rejects(signing, error => !(error instanceof BrowserLandingStallError && error.step === "duo-clearance"));
    assert.equal(page.url(), DUO_PROMPT, "the unrelated chain did reach Duo");
    assert.equal(credentialReads, 0);
    assert.equal(posts, 0);
  } finally { await browserContext.close(); }
});

it("waits through an idle intermediate page for a shared session to reach the application", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const application = new URL("/app/fixture", context.config.urls.kuali.prod.entry).href;
    const entry = new URL("/app/fixture-entry", context.config.urls.kuali.prod.entry).href;
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 4000, duoApprovalSeconds: 1 },
      urls: { ...context.config.urls, kuali: { prod: { entry } } } };
    let credentialReads = 0;
    await browserContext.route("**/*", route => {
      const url = route.request().url();
      if (url === entry) return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0; url=${SSO}">` });
      // The SSO hop stays idle for over a second before passing the session through.
      if (url === SSO) return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="1.5; url=${application}">` });
      if (url === application) return route.fulfill({ contentType: "text/html", body: '<div role="menubar"></div>' });
      return route.abort();
    });
    const result = await kualiLoginRecipe({ ...context, page, config,
      get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
    assert.equal(result, "already-authenticated", "the idle hop did not start a Duo ceremony");
    assert.equal(credentialReads, 0);
    assert.equal(evidence()[0]?.url, application);
  } finally { await browserContext.close(); }
});

it("refuses a Duo landing whose HTTP redirect chain passes an unrelated origin that never commits", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const entry = new URL("/app/fixture-entry", context.config.urls.kuali.prod.entry).href, unrelated = "https://unrelated.fixture.invalid/hop";
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 1000, duoApprovalSeconds: 1 },
      urls: { ...context.config.urls, kuali: { prod: { entry } } } };
    let credentialReads = 0, posts = 0;
    await browserContext.route("**/*", async route => {
      const url = route.request().url();
      if (route.request().method() === "POST") { posts++; await route.abort(); return; }
      // The entry commits; only the unrelated hop's HTTP redirect sits between it and Duo, so commits alone would admit it.
      if (url === entry) { await route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0; url=${unrelated}">` }); return; }
      if (url === unrelated) { await route.fulfill({ status: 302, headers: { location: DUO_PROMPT } }); return; }
      if (url === DUO_PROMPT) { await route.fulfill({ contentType: "text/html", body: "<main>Duo prompt</main>" }); return; }
      await route.abort();
    });
    const signing = kualiLoginRecipe({ ...context, page, config,
      get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
    const refusal: unknown = await signing.then(() => undefined, (error: unknown) => error);
    assert.ok(refusal !== undefined && !(refusal instanceof BrowserLandingStallError && refusal.step === "duo-clearance"), String(refusal));
    assert.equal(page.url(), DUO_PROMPT, `the redirect chain did reach Duo: ${String(refusal)}`);
    assert.equal(credentialReads, 0);
    assert.equal(posts, 0);
  } finally { await browserContext.close(); }
});

it("admits a Duo landing redirected by HTTP straight from the configured application", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const entry = new URL("/app/fixture-entry", context.config.urls.kuali.prod.entry).href;
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 1000, duoApprovalSeconds: 1 },
      urls: { ...context.config.urls, kuali: { prod: { entry } } } };
    await browserContext.route("**/*", async route => {
      const url = route.request().url();
      if (url === entry) { await route.fulfill({ status: 302, headers: { location: DUO_PROMPT } }); return; }
      if (url === DUO_PROMPT) { await route.fulfill({ contentType: "text/html", body: "<main>Duo prompt</main>" }); return; }
      await route.abort();
    });
    await assert.rejects(kualiLoginRecipe({ ...context, page, config }), error => error instanceof BrowserLandingStallError && error.step === "duo-clearance");
  } finally { await browserContext.close(); }
});

it("waits through a slow pass-through on the application's own origin without taking the Duo lease", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "kuali");
    const application = new URL("/app/fixture", context.config.urls.kuali.prod.entry).href;
    const entry = new URL("/app/fixture-entry", context.config.urls.kuali.prod.entry).href;
    const config = { ...context.config, timeouts: { ...context.config.timeouts, navigationMs: 4000, duoApprovalSeconds: 1 },
      urls: { ...context.config.urls, kuali: { prod: { entry } } } };
    let credentialReads = 0;
    await browserContext.route("**/*", route => {
      const url = route.request().url();
      // The application's entry page holds still for over a second before its session passes through.
      if (url === entry) return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="1.5; url=${application}">` });
      if (url === application) return route.fulfill({ contentType: "text/html", body: '<div role="menubar"></div>' });
      return route.abort();
    });
    const result = await kualiLoginRecipe({ ...context, page, config,
      get credentials(): typeof context.credentials { credentialReads++; throw new Error("fixture credentials must not be read"); } });
    assert.equal(result, "already-authenticated");
    assert.equal(credentialReads, 0);
    assert.equal(evidence()[0]?.url, application);
  } finally { await browserContext.close(); }
});
