import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";
import { submitPinnedUcsdSsoCredentials, waitForUcsdDuoSignIn } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: "chromium", headless: true }); });
afterAll(async () => { await browser?.close(); });

const SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const form = () => `<form action="${SSO}" method="post"><input id="ssousername" name="username"><input id="ssopassword" type="password" name="password"><button name="_eventId_proceed">Sign in</button></form>`;

it("waits through a client redirect and a delayed ready form before acquiring credentials", async () => {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext();
    await installNativeSsoGuard(context);
    let acquisitions = 0, submissions = 0;
    await context.route("**/*", async route => {
      if (route.request().method() === "POST") submissions++;
      await route.fulfill({ contentType: "text/html", body: "<main>Loading</main>" });
    });
    const page = await context.newPage();
    await page.goto("https://duo.ucsd.edu/");
    const signing = (async () => {
      assert.equal(await waitForUcsdDuoSignIn(page, () => undefined, 1000), "sso-form");
      await submitPinnedUcsdSsoCredentials(page, async () => {
        acquisitions++;
        return { userId: "synthetic-user", password: "synthetic-password" };
      }, () => undefined, { timeout: 1000, path: "/tritON/profile/SAML2/Redirect/SSO" });
    })();
    void signing.catch(() => undefined);
    assert.equal(acquisitions, 0);
    await page.evaluate(url => { location.href = url; }, SSO);
    await page.waitForURL(SSO);
    assert.equal(acquisitions, 0);
    await page.locator("body").evaluate((body, html) => { body.innerHTML = html; }, form().replace('type="password"', 'type="password" disabled'));
    assert.equal(acquisitions, 0);
    await page.locator("#ssopassword").evaluate(element => { if (element instanceof HTMLInputElement) element.disabled = false; });
    await signing;
    assert.equal(acquisitions, 1); assert.equal(submissions, 1);
  } finally { await context?.close(); }
});

it("waits at duo.ucsd.edu for a delayed client redirect to the exact a5 form", async () => {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext();
    await installNativeSsoGuard(context);
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: route.request().url() === SSO ? form() : "<main>Loading</main>" }));
    const page = await context.newPage();
    await page.goto("https://duo.ucsd.edu/");
    const landing = waitForUcsdDuoSignIn(page, () => undefined, 1000);
    void landing.catch(() => undefined);
    await page.evaluate(url => { setTimeout(() => { location.href = url; }, 50); }, SSO);
    assert.equal(await landing, "sso-form");
    assert.equal(page.url(), SSO);
    assert.equal(await page.locator("#ssopassword").inputValue(), "");
  } finally { await context?.close(); }
});

it("reports redirect and form timeouts without acquiring or sending credentials", async () => {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext();
    await installNativeSsoGuard(context);
    let submissions = 0;
    await context.route("**/*", async route => {
      if (route.request().method() === "POST") submissions++;
      await route.fulfill({ contentType: "text/html", body: form() });
    });
    const page = await context.newPage();
    for (const url of ["https://elsewhere.invalid/", SSO.replace("/tritON/", "/idp/"), SSO.replace("a5.ucsd.edu", "a5.ucsd.edu.invalid")]) {
      await page.goto(url);
      await assert.rejects(waitForUcsdDuoSignIn(page, () => undefined, 100), { message: "UCSD_SSO_REDIRECT_TIMEOUT" });
      assert.equal(await page.locator("#ssopassword").inputValue(), "");
    }
    await page.goto(SSO);
    await page.locator("#ssopassword").evaluate(element => { if (element instanceof HTMLInputElement) element.disabled = true; });
    await assert.rejects(waitForUcsdDuoSignIn(page, () => undefined, 100), { message: "UCSD_SSO_FORM_TIMEOUT" });
    assert.equal(submissions, 0);
  } finally { await context?.close(); }
});

it("hands a direct Duo landing back without treating a page on another host as an SSO form", async () => {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext();
    await installNativeSsoGuard(context);
    let submissions = 0;
    await context.route("**/*", async route => {
      if (route.request().method() !== "GET") submissions++;
      await route.fulfill({ contentType: "text/html", body: form() });
    });
    const page = await context.newPage();
    for (const url of ["https://duosecurity.com/", "https://test.duosecurity.com/"]) {
      await page.goto(url);
      assert.equal(await waitForUcsdDuoSignIn(page, () => undefined, 100), "duo");
      assert.equal(await page.locator("#ssopassword").inputValue(), "");
    }
    for (const url of ["https://duo.ucsd.edu/", "http://test.duosecurity.com/", "https://test.duosecurity.com:444/", "https://duosecurity.com.invalid/", "https://duo.ucsd.edu.invalid/"]) {
      await page.goto(url);
      await assert.rejects(waitForUcsdDuoSignIn(page, () => undefined, 100), { message: "UCSD_SSO_REDIRECT_TIMEOUT" });
    }
    assert.equal(submissions, 0);
  } finally { await context?.close(); }
});
