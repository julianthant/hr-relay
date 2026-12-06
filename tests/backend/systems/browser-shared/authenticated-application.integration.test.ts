import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, it, vi } from "vitest";
import { assertAuthenticatedApplication, probeSessionCookie } from "../../../../src/backend/systems/browser-shared/authenticated-application.js";
import { BrowserLoginError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";
import { verifyUcsdAuthenticatedApplication } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";
import { verifyNewKronosAuthenticatedApplication } from "../../../../src/backend/systems/new-kronos/session.js";
import { createSystemSessionTestWorld } from "../../../support/helpers/backend/system-session-world.js";

const { contextFor } = createSystemSessionTestWorld();

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: "chromium", headless: true }); });
afterAll(async () => { await browser?.close(); });

async function guardedContext() {
  const context = await browser.newContext();
  await installNativeSsoGuard(context);
  return context;
}

const kronosSso = "https://a5.ucsd.edu/tritON/profile/SAML2/POST/SSO";
const kronosForm = `<form action="${kronosSso}" method="post"><input id="ssousername" name="username"><input id="ssopassword" type="password" name="password"><button name="_eventId_proceed">Sign in</button></form>`;
const kronosHome = "https://ucsd-sso.prd.mykronos.com/wfd/home";
const kronosHops = [
  "https://relay-audit-fixture-three-1.relay-audit-fixture-three-2.mykronos.com/fixture/UI",
  "https://relay-audit-fixture-three-1.relay-audit-fixture-three-2.mykronos.com/fixture/XUI/",
  "https://relay-audit-fixture-four-1.relay-audit-fixture-four-2.mykronos.com/fixture/SSOPOST/fixture/idp",
  kronosSso,
  kronosHome,
];

it.each(["application", "sign-in form", "missing cookie"] as const)("proves the final WFD document after the reset redirect chain (%s)", async landing => {
  const browserContext = await guardedContext();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const schedule = globalThis.setTimeout;
  const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args: unknown[]) => {
    const timer = schedule(callback, delay, ...args);
    if (delay === 250) queueMicrotask(() => vi.advanceTimersByTime(delay));
    return timer;
  });
  try {
    const page = await browserContext.newPage();
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    let returned = false;
    await browserContext.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: returned && landing === "sign-in form" ? kronosForm : "<main>Loading</main>",
    }));
    await page.goto(kronosHome, { waitUntil: "domcontentloaded" });
    await browserContext.addCookies([{ url: kronosHome, name: "kronosAuthToken", value: "fixture" }]);
    const cookies = browserContext.cookies.bind(browserContext);
    const reads = vi.spyOn(browserContext, "cookies").mockImplementationOnce(async urls => {
      const beforeRedirect = await cookies(urls);
      for (const hop of kronosHops) {
        returned = hop === kronosHome;
        await page.goto(hop);
      }
      if (landing === "missing cookie") await browserContext.clearCookies();
      return beforeRedirect;
    });
    const verifying = assertAuthenticatedApplication("new-kronos", { ...context, page }, verifyNewKronosAuthenticatedApplication);
    if (landing === "application") {
      assert.equal((await verifying).url, kronosHome);
      assert.equal(evidence().length, 1);
    } else {
      const check = landing === "sign-in form" ? "sign-in-form-absent" : "positive-evidence";
      await assert.rejects(verifying, { step: "verify-landing", check, observedUrl: kronosHome });
      assert.deepEqual(evidence(), []);
    }
    assert.ok(reads.mock.calls.length >= 2, "the replacement document requires its own cookie proof");
  } finally {
    timers.mockRestore();
    vi.useRealTimers();
    await browserContext.close();
  }
});

it("waits for WFD when final verification starts on the SAML return hop", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    await browserContext.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<main>Application</main>" }));
    await page.goto(kronosSso);
    await browserContext.addCookies([{ url: kronosHome, name: "kronosAuthToken", value: "fixture" }]);
    const reads = vi.spyOn(browserContext, "cookies");
    const { context } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    const [proof] = await Promise.all([
      assertAuthenticatedApplication("new-kronos", { ...context, page }, verifyNewKronosAuthenticatedApplication),
      page.goto(kronosHome),
    ]);
    assert.equal(proof.url, kronosHome);
    assert.deepEqual(reads.mock.calls, [[kronosHome]]);
  } finally { await browserContext.close(); }
});

it("reports the exact WFD route observation even if the page moves before the refusal is raised", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    await browserContext.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<main>Loading</main>" }));
    await page.goto(kronosSso);
    const { context } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    await assert.rejects(assertAuthenticatedApplication("new-kronos", { ...context, page }, async input => {
      const refused = await verifyNewKronosAuthenticatedApplication(input);
      await page.goto(kronosHome);
      return refused;
    }), { step: "verify-landing", check: "application-route", observedUrl: kronosSso });
  } finally { await browserContext.close(); }
});

it("refuses a replacement form when WFD still shows the previous document during a pending navigation", async () => {
  const browserContext = await guardedContext();
  const release = Promise.withResolvers<void>();
  try {
    const page = await browserContext.newPage();
    const requested = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const replacement = kronosHome + "?fixture=return";
    await browserContext.route("**/*", async route => {
      const returning = route.request().url() === replacement;
      if (returning) {
        requested.resolve();
        await release.promise;
      }
      await route.fulfill({ contentType: "text/html", body: returning ? kronosForm : "<main>WFD</main>" });
    });
    await page.goto(kronosHome);
    await browserContext.addCookies([{ url: kronosHome, name: "kronosAuthToken", value: "fixture" }]);
    const locator = page.locator.bind(page);
    let redirected = false;
    vi.spyOn(page, "locator").mockImplementation((selector, options) => {
      const control = locator(selector, options);
      if (!redirected && selector.includes('form[name="loginForm"]')) {
        const count = control.count.bind(control);
        vi.spyOn(control, "count").mockImplementationOnce(async () => {
          const present = await count();
          redirected = true;
          await page.evaluate(url => { location.assign(url); }, replacement);
          await requested.promise;
          observed.resolve();
          return present;
        });
      }
      return control;
    });
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    const verifying = assertAuthenticatedApplication("new-kronos", { ...context, page }, verifyNewKronosAuthenticatedApplication);
    const checked = assert.rejects(verifying, { check: "sign-in-form-absent", observedUrl: replacement });
    void checked.catch(() => undefined);
    await observed.promise;
    assert.equal(page.url(), kronosHome);
    await new Promise<void>(resolve => setImmediate(resolve));
    release.resolve();
    await page.waitForURL(replacement);
    await checked;
    assert.deepEqual(evidence(), []);
  } finally { release.resolve(); await browserContext.close(); }
});

it("expires a blocked WFD proof before a late cookie read can record evidence", async () => {
  const browserContext = await guardedContext();
  const release = Promise.withResolvers<void>();
  try {
    const page = await browserContext.newPage();
    await browserContext.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<main>WFD</main>" }));
    await page.goto(kronosHome);
    await browserContext.addCookies([{ url: kronosHome, name: "kronosAuthToken", value: "fixture" }]);
    const { context, evidence } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    const entered = Promise.withResolvers<void>();
    const cookies = await browserContext.cookies(kronosHome);
    vi.spyOn(browserContext, "cookies").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return cookies;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const verifying = assertAuthenticatedApplication("new-kronos", { ...context, page }, verifyNewKronosAuthenticatedApplication);
    let refusal: unknown;
    const settled = verifying.catch((error: unknown) => { refusal = error; });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(20_001);
    const expired = refusal;
    release.resolve();
    vi.useRealTimers();
    await settled;
    assert.ok(expired instanceof BrowserLoginError, "the assertion must settle while the cookie read is still blocked");
    assert.equal(expired.step, "verify-landing");
    assert.match(expired.detail, /deadline/u);
    assert.deepEqual(evidence(), []);
  } finally { release.resolve(); vi.useRealTimers(); await browserContext.close(); }
});

it("keeps the tested WFD URL on a proof invalidated by navigation", async () => {
  const browserContext = await guardedContext();
  try {
    const page = await browserContext.newPage();
    await browserContext.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<main>WFD</main>" }));
    await page.goto(kronosHome);
    const { context } = await contextFor({ url: "about:blank" }, undefined, "new-kronos");
    await assert.rejects(assertAuthenticatedApplication("new-kronos", { ...context, page }, () =>
      verifyUcsdAuthenticatedApplication("new-kronos", page, {
        assertCurrent: context.assertCurrent,
        urlIsApplication: url => url === kronosHome,
        urlRefusal: "expected WFD",
        positive: async () => {
          await page.goto(kronosSso);
          return { holds: true, detail: "fixture cookie" };
        },
      })), { check: "application-route", observedUrl: kronosHome });
  } finally { await browserContext.close(); }
});

it("requires the session cookie to apply to the current application path", async () => {
  const context = await guardedContext();
  try {
    const domain = "application.example.invalid";
    await context.route("**/*", route => route.fulfill({ body: "Application" }));
    await context.addCookies([{ domain, name: "sid", value: "fixture", path: "/app" }]);
    const page = await context.newPage();
    const probe = () => probeSessionCookie(page, {
      assertCurrent: () => undefined, name: "sid", domainSuffix: domain, issuer: "application",
    });
    for (const [path, applies] of [["/app", true], ["/app/home", true], ["/application", false]] as const) {
      await page.goto(`https://${domain}${path}`);
      assert.equal((await probe()).holds, applies, path);
    }
  } finally { await context.close(); }
});

it.each(["cookie read", "absence check"] as const)("refuses mixed application documents after a reload during %s", async stage => {
  const context = await guardedContext();
  try {
    const domain = "application.example.invalid";
    const url = `https://${domain}/app`;
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: "Application" }));
    await context.addCookies([{ domain, path: "/app", name: "sid", value: "fixture" }]);
    const page = await context.newPage();
    await page.goto(url);
    const assertCurrent = () => undefined;
    const result = await verifyUcsdAuthenticatedApplication("crm", page, {
      assertCurrent, urlIsApplication: raw => raw === url, urlRefusal: "unexpected application URL",
      positive: async () => {
        const fact = await probeSessionCookie(page, { assertCurrent, name: "sid", domainSuffix: domain, issuer: "application" });
        if (stage === "cookie read") await page.reload();
        return fact;
      },
      additionalAbsences: [async () => {
        if (stage === "absence check") await page.reload();
        return { holds: true, detail: "no sign-in control" };
      }],
    });
    assert.equal(result.authenticated, false);
  } finally { await context.close(); }
});
