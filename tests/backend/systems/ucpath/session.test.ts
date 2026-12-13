import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { assertAuthenticatedApplication } from "../../../../src/backend/systems/browser-shared/authenticated-application.js";
import { BrowserLoginError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { buildNodeFailureRecord } from "../../../../src/backend/runtime/execution/run-failure.js";
import { projectFailureForOperator } from "../../../../src/models/trust/failure.js";
import { NodeIdSchema, TaskIdSchema } from "../../../../src/rules/identity/ids.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { isAuthenticatedUcpathAppUrl, isUcpathPostSsoLanding, ucpathLoginRecipe, verifyUcpathAuthenticatedApplication } from "../../../../src/backend/systems/ucpath/session.js";
import type { FakePageScript } from "../../../support/helpers/browser/fake-login-page.js";
import {
  contextFor, CREDENTIALS, DISCOVERY, NO_SIGN_IN_FORMS, PS_TOKEN, SSO,
  UCPATH_APP, UCPATH_ENTRY, UCPATH_PORTAL, UCPATH_PUBLIC_PORTAL,
} from "./session-fixture.js";
import * as login from "./session-login-failures.js";

describe("ucpath landing verification", () => {
  it("requires a PeopleSoft application route, not just the UC host", () => {
    assert.equal(isAuthenticatedUcpathAppUrl(UCPATH_APP), true);
    assert.equal(isAuthenticatedUcpathAppUrl(UCPATH_ENTRY), true);
    assert.equal(
      isAuthenticatedUcpathAppUrl(
        "https://ucphrprdpub.universityofcalifornia.edu/psp/ucphrprd/EMPLOYEE/HRMS/c/profile",
      ),
      true,
    );
    for (const rejected of [
      UCPATH_PUBLIC_PORTAL,
      "https://ucpath.universityofcalifornia.edu/dashboard",
      DISCOVERY,
      SSO,
      "https://duosecurity.com/frame/prompt",
      "https://ucpath.ucsd.edu/login",
      "https://ucphrprdpub.universityofcalifornia.edu/psp/ucphrprd/?cmd=login",
      "https://ucphrprdpub.universityofcalifornia.edu/psp/ucphrprd/?cmd=expire",
      "https://ucphrprdpub.universityofcalifornia.edu/Shibboleth.sso/SAML2/POST",
      "chrome-error://chromewebdata/",
    ]) {
      assert.equal(isAuthenticatedUcpathAppUrl(rejected), false, rejected);
    }
  });

  it("keeps the post-SSO WAIT predicate deliberately wider than the proof", () => {
    assert.equal(isUcpathPostSsoLanding(UCPATH_PUBLIC_PORTAL), true);
    assert.equal(isAuthenticatedUcpathAppUrl(UCPATH_PUBLIC_PORTAL), false);
    assert.equal(isUcpathPostSsoLanding(DISCOVERY), false);
    assert.equal(isUcpathPostSsoLanding(SSO), false);
  });
});

describe("authenticated-application proof", () => {
  it("proves a UCPath session from the session cookie AND the absent sign-in forms", async () => {
    const { context, evidence } = await contextFor({
      url: UCPATH_APP,
      elements: NO_SIGN_IN_FORMS,
      cookies: [PS_TOKEN],
    });
    const probe = await verifyUcpathAuthenticatedApplication(context);
    assert.ok(probe.authenticated);
    assert.equal(probe.evidence.system, "ucpath");
    assert.equal(probe.evidence.url, UCPATH_APP);
    assert.match(probe.evidence.positive, /PS_TOKEN session cookie/);
    assert.match(probe.evidence.negative, /TritON SSO form is absent/);
    assert.match(probe.evidence.negative, /PeopleSoft signon form is absent/);
    assert.deepEqual(evidence(), []);
  });
  it("refuses the public portal even when a session cookie exists", async () => {
    const { context } = await contextFor({
      url: UCPATH_PUBLIC_PORTAL,
      elements: NO_SIGN_IN_FORMS,
      cookies: [PS_TOKEN],
    });
    const probe = await verifyUcpathAuthenticatedApplication(context);
    assert.ok(!probe.authenticated);
    assert.match(probe.reason, /not a UCPath PeopleSoft application route/);
  });
  it("refuses the PeopleSoft signon page, which shares the application's URL shape", async () => {
    const { context } = await contextFor({
      url: UCPATH_ENTRY,
      elements: { ...NO_SIGN_IN_FORMS, "peoplesoft-signon": { count: 1 } },
    });
    const probe = await verifyUcpathAuthenticatedApplication(context);
    assert.ok(!probe.authenticated);
    assert.match(probe.reason, /never issued its PS_TOKEN session cookie/);
    const withStaleSession = await contextFor({
      url: UCPATH_ENTRY,
      elements: { ...NO_SIGN_IN_FORMS, "peoplesoft-signon": { count: 1 } },
      cookies: [PS_TOKEN],
    });
    const second = await verifyUcpathAuthenticatedApplication(withStaleSession.context);
    assert.ok(!second.authenticated);
    assert.match(second.reason, /PeopleSoft signon form is still present/);
  });
  it("refuses a page still showing the UCSD SSO form", async () => {
    const { context } = await contextFor({
      url: UCPATH_APP,
      elements: { ...NO_SIGN_IN_FORMS, "sso-submit": { count: 1 } },
      cookies: [PS_TOKEN],
    });
    const probe = await verifyUcpathAuthenticatedApplication(context);
    assert.ok(!probe.authenticated);
    assert.match(probe.reason, /TritON SSO form is still present/);
  });
  it("does not accept PS_TOKENEXPIRE, a blank token, or a foreign domain", async () => {
    for (const issued of [
      { ...PS_TOKEN, name: "PS_TOKENEXPIRE" },
      { ...PS_TOKEN, value: "" },
      { ...PS_TOKEN, domain: "ucpath.ucsd.edu" },
    ]) {
      const { context } = await contextFor({
        url: UCPATH_APP,
        elements: NO_SIGN_IN_FORMS,
        cookies: [issued],
      });
      const probe = await verifyUcpathAuthenticatedApplication(context);
      assert.ok(!probe.authenticated, `${issued.name} ${issued.domain}`);
      assert.match(probe.reason, /never issued its PS_TOKEN session cookie/);
    }
  });
  it("treats an unreadable cookie store as unproven, never as proven", async () => {
    const { context } = await contextFor({
      url: UCPATH_APP,
      elements: NO_SIGN_IN_FORMS,
      cookieStoreFailsWith: "context detached",
    });
    const probe = await verifyUcpathAuthenticatedApplication(context);
    assert.ok(!probe.authenticated);
    assert.match(probe.reason, /could not be read, so UCPath PeopleSoft cannot be proven/);
  });
});

describe("ucpath login recipe", () => {
  it("reuses a PROVEN session without navigating, and records what proved it", async () => {
    const { context, harness, evidence } = await contextFor({
      url: UCPATH_APP,
      elements: NO_SIGN_IN_FORMS,
      cookies: [PS_TOKEN],
    });
    assert.equal(await ucpathLoginRecipe(context), "already-authenticated");
    assert.deepEqual(harness.actions(), []);
    assert.deepEqual(harness.filled(), []);
    assert.equal(evidence().length, 1);
    assert.match(evidence()[0]?.positive ?? "", /PS_TOKEN/);
  });

  it("REGRESSION: the public portal never short-circuits the login", async () => {
    const { context, harness } = await contextFor({
      url: "about:blank",
      navigation: { [UCPATH_PORTAL]: UCPATH_PUBLIC_PORTAL },
      elements: {
        "portal-login": { navigatesTo: SSO },
        "campus-link": { count: 0 },
        "sso-submit": { count: 0 },
      },
      cookies: [PS_TOKEN],
    });
    await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
      assert.ok(error instanceof BrowserLoginError);
      assert.equal(error.step, "navigate-login-entry");
      assert.match(error.detail, /neither campus discovery, nor the SSO form/);
      return true;
    });
    assert.equal(harness.actions().includes("click:portal-login"), true);
  });

  it("names a redirect to the UCPath maintenance page instead of a sign-in failure", async () => {
    const maintenance = "https://ucpath-notifications.universityofcalifornia.edu/ucpath-maintenance.html";
    const { context } = await contextFor({
      url: "about:blank",
      navigation: { [UCPATH_PORTAL]: UCPATH_PORTAL },
      elements: {
        "portal-login": { navigatesTo: maintenance },
        "campus-link": { count: 0 },
        "sso-submit": { count: 0 },
      },
    });
    await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
      assert.ok(error instanceof BrowserLoginError);
      assert.equal(error.code, "UCPATH_MAINTENANCE");
      assert.equal(error.message, ERROR_CATALOG.UCPATH_MAINTENANCE.text);
      assert.equal(error.step, "navigate-login-entry");
      assert.equal(error.observedUrl, maintenance);
      return true;
    });
  });

  it.each([
    { portal: "a portal control", backgrounded: false },
    { portal: "the backgrounded campus portal", backgrounded: true },
  ])("walks from $portal through campus discovery and SSO to the verified landing", async ({ backgrounded }) => {
    const { context, harness, evidence } = await contextFor({
      url: "about:blank",
      navigation: { [UCPATH_PUBLIC_PORTAL]: DISCOVERY },
      elements: {
        "portal-login": backgrounded
          ? { failWith: "locator.click: Timeout waiting for element to be stable" }
          : { navigatesTo: DISCOVERY },
        "campus-link": { navigatesTo: SSO },
        "sso-submit": {},
        "sso-username": {},
        "sso-password": {},
      },
      elementsByUrl: { [UCPATH_APP]: NO_SIGN_IN_FORMS },
      settlesTo: [UCPATH_APP],
      cookiesByUrl: { [UCPATH_APP]: [PS_TOKEN] },
    }, undefined, backgrounded ? UCPATH_PUBLIC_PORTAL : null);
    assert.equal(await ucpathLoginRecipe(context), "logged-in");
    assert.deepEqual(harness.actions(), [
      `goto:${UCPATH_PORTAL}`,
      backgrounded ? `goto:${UCPATH_PUBLIC_PORTAL}` : "click:portal-login",
      "click:campus-link",
      "click:sso-submit",
    ]);
    assert.deepEqual(harness.filled(), [
      `sso-username=${CREDENTIALS.userId}`,
      `sso-password=${CREDENTIALS.password}`,
    ]);
    assert.equal(harness.url(), UCPATH_APP);
    assert.equal(evidence().length, 1);
  });
  it("enters the application when SSO returns to the portal instead", async () => {
    const { context, harness } = await contextFor({
      url: "about:blank",
      navigation: { [UCPATH_PORTAL]: UCPATH_PORTAL, [UCPATH_ENTRY]: UCPATH_APP },
      elements: {
        "portal-login": { navigatesTo: SSO },
        "campus-link": { count: 0 },
        "sso-submit": {},
        "sso-username": {},
        "sso-password": {},
      },
      elementsByUrl: { [UCPATH_APP]: NO_SIGN_IN_FORMS },
      settlesTo: [UCPATH_PUBLIC_PORTAL],
      cookiesByUrl: { [UCPATH_APP]: [PS_TOKEN] },
    });
    assert.equal(await ucpathLoginRecipe(context), "logged-in");
    assert.equal(harness.actions().includes(`goto:${UCPATH_ENTRY}`), true);
    assert.equal(harness.url(), UCPATH_APP);
  });
  const buildPage = new URL(
    "/psp/ucphrprd/EMPLOYEE/HRMS/s/WEBLIB_IS_PB.ISCRIPT1.FieldFormula.IScript_BuildPage",
    UCPATH_ENTRY,
  ).href;
  const interruptedEntry = `page.goto: Navigation to "${UCPATH_ENTRY}" is interrupted by another navigation to "${buildPage}"`;

  async function interruptedLanding(overrides: Partial<FakePageScript> = {}): Promise<Awaited<ReturnType<typeof contextFor>>> {
    return await contextFor({
      url: "about:blank",
      elements: {
        "portal-login": { navigatesTo: SSO },
        "campus-link": { count: 0 },
        "sso-submit": {},
        "sso-username": {},
        "sso-password": {},
      },
      elementsByUrl: { [UCPATH_ENTRY]: NO_SIGN_IN_FORMS },
      navigationFailures: { [UCPATH_ENTRY]: { message: interruptedEntry, landedAt: buildPage } },
      settlesTo: [UCPATH_PUBLIC_PORTAL, UCPATH_ENTRY],
      cookiesByUrl: { [UCPATH_ENTRY]: [PS_TOKEN] },
      ...overrides,
    });
  }
  it("observes the exact entry after the known BuildPage interruption and proves authentication", async () => {
    const { context, harness, evidence } = await interruptedLanding();
    assert.equal(await ucpathLoginRecipe(context), "logged-in");
    assert.equal(harness.url(), UCPATH_ENTRY);
    assert.equal(harness.actions().filter((action) => action === `goto:${UCPATH_ENTRY}`).length, 1);
    assert.equal(evidence().length, 1);
  });

  it.each([
    ["missing session cookie", { cookiesByUrl: {} }],
    ["remaining sign-in form", { elementsByUrl: { [UCPATH_ENTRY]: { ...NO_SIGN_IN_FORMS, "peoplesoft-signon": { count: 1 } } } }],
    ["wrong final route", { settlesTo: [UCPATH_PUBLIC_PORTAL, UCPATH_APP] }],
    ["unsettled redirect", { settlesTo: [UCPATH_PUBLIC_PORTAL, undefined] }],
    ["foreign redirect", { navigationFailures: { [UCPATH_ENTRY]: { message: interruptedEntry, landedAt: "https://example.invalid/psp/ucphrprd/EMPLOYEE/HRMS/s/WEBLIB_IS_PB.ISCRIPT1.FieldFormula.IScript_BuildPage" } } }],
    ["unrelated navigation error", { navigationFailures: { [UCPATH_ENTRY]: { message: "page.goto: net::ERR_CONNECTION_RESET", landedAt: buildPage } } }],
  ] satisfies ReadonlyArray<readonly [string, Partial<FakePageScript>]>) ("refuses the interrupted entry with %s", async (_name, overrides) => {
    const { context, harness, evidence } = await interruptedLanding(overrides);
    await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
      assert.ok(error instanceof BrowserLoginError);
      assert.equal(error.step, "verify-landing");
      return true;
    });
    assert.equal(harness.actions().filter((action) => action === `goto:${UCPATH_ENTRY}`).length, 1);
    assert.deepEqual(evidence(), []);
  });

  it("refuses a logged-in landing that never got a PeopleSoft session", login.missingSessionCookie);
  it("fails loud, naming the step, when the SSO form never renders", login.missingSsoForm);

  it("fails loud, naming the stale chain, when the username field matches nothing", login.missingUsername);

  it("fails loud when Duo never clears, and never names a credential", login.duoTimeout);

  it("refuses the moment Duo renders its terminal refusal, without waiting out the landing", login.duoRefusal);

  it("still reports a plain Duo stall as a stall — the refusal probe is not a catch-all", login.duoStall);

  it("diagnoses a landing before acquisition expires and excludes URL secrets", login.sanitizedLandingDiagnosis);

  it("bounds a stuck diagnosis before the acquisition deadline", login.boundedLandingDiagnosis);

  it("recovers a visible Shibboleth stale request once inside the same ceremony deadline", login.recoverStaleRequest);

  it("refuses stale text outside UCSD Shibboleth and an exhausted recovery budget", login.rejectUnsafeRecovery);

  it("diagnoses the Shibboleth stale-request page specifically", login.staleRequestDiagnosis);

  it("refuses a landing that still shows the SSO form", login.lingeringSsoForm);
  it("stops on cancellation instead of finishing the ceremony", async () => {
    const controller = new AbortController();
    controller.abort();
    const { context, harness } = await contextFor({ url: "about:blank" }, controller.signal);
    await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
      assert.ok(error instanceof BrowserLoginError);
      assert.equal(error.code, "UCPATH_SIGN_IN_FAILED");
      assert.equal(error.step, "navigate-login-entry");
      assert.equal(error.detail, "the session was cancelled");
      return true;
    });
    assert.deepEqual(harness.actions(), []);
  });
});

const FIXTURE_EMPLOYEE_ID = "10456712";

describe("ucpath sign-in refusal record", () => {
  async function storedRefusal(
    script: FakePageScript,
    check: "application-route" | "positive-evidence" | "sign-in-form-absent",
    pageOrigin: string,
    pagePath: string,
  ) {
    const { context } = await contextFor(script);
    let refusal: unknown;
    try {
      await assertAuthenticatedApplication("ucpath", context, verifyUcpathAuthenticatedApplication);
    } catch (error) {
      refusal = error;
    }
    assert.ok(refusal instanceof BrowserLoginError);
    const taskId = TaskIdSchema.parse("ucpath/search-person-org");
    const failure = buildNodeFailureRecord({ writes: [], run: QUEUED_RUN,
      failureId: "10000000-0000-4000-8000-000000000007", nodeId: NodeIdSchema.parse("searching"), taskId,
      error: new TaskError(taskId, refusal.code, refusal.message, { cause: refusal }),
      occurredAt: "2026-08-29T08:00:00.000Z" });
    assert.equal(failure.debug?.signInRefusal?.check, check);
    assert.equal(failure.debug?.signInRefusal?.step, "verify-landing");
    assert.equal(failure.debug?.signInRefusal?.pageOrigin, pageOrigin);
    assert.equal(failure.debug?.signInRefusal?.pagePath, pagePath);
    assert.equal(projectFailureForOperator(failure).summary, "UCPath sign-in failed.");
    const stored = JSON.stringify(failure);
    assert.equal(stored.includes(FIXTURE_EMPLOYEE_ID), false);
    assert.equal(stored.includes("frag-canary"), false);
  }

  it("names the application-route, positive-evidence and sign-in-form-absent checks", async () => {
    const queried = (url: string) => `${url}?EMPLID=${FIXTURE_EMPLOYEE_ID}#frag-canary`;
    await storedRefusal({
      url: queried("https://ucpath.universityofcalifornia.edu/"),
      elements: NO_SIGN_IN_FORMS,
      cookies: [PS_TOKEN],
    }, "application-route", "https://ucpath.universityofcalifornia.edu", "/");
    await storedRefusal({
      url: queried(UCPATH_APP),
      elements: NO_SIGN_IN_FORMS,
    }, "positive-evidence", "https://ucphrprdpub.universityofcalifornia.edu", "/psc/ucphrprd/EMPLOYEE/HRMS/");
    await storedRefusal({
      url: queried(UCPATH_APP),
      elements: { ...NO_SIGN_IN_FORMS, "peoplesoft-signon": { count: 1 } },
      cookies: [PS_TOKEN],
    }, "sign-in-form-absent", "https://ucphrprdpub.universityofcalifornia.edu", "/psc/ucphrprd/EMPLOYEE/HRMS/");
  });
});
