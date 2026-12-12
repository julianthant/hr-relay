import assert from "node:assert/strict";
import { vi } from "vitest";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { BrowserLoginError, BrowserLandingStallError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { ucpathLoginRecipe } from "../../../../src/backend/systems/ucpath/session.js";
import { NEVER_SETTLES } from "../../../support/helpers/browser/fake-login-page.js";
import { contextFor, DISCOVERY, NO_SIGN_IN_FORMS, PS_TOKEN, SSO, UCPATH_APP, UCPATH_PORTAL } from "./session-fixture.js";

const DUO_PROMPT = "https://api-ce13a1a7.duosecurity.com/prompt/DA6QL3UFNF54WTIT1EQC";

export async function missingSessionCookie() {
  const { context } = await contextFor({
    url: "about:blank",
    navigation: { [UCPATH_PORTAL]: UCPATH_PORTAL },
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": {},
      "sso-username": {},
      "sso-password": {},
    },
    elementsByUrl: { [UCPATH_APP]: NO_SIGN_IN_FORMS },
    settlesTo: [UCPATH_APP],
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.step, "verify-landing");
    assert.match(error.detail, /the login could not prove the authenticated application/);
    assert.match(error.detail, /never issued its PS_TOKEN session cookie/);
    return true;
  });
}

export async function missingSsoForm() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: DISCOVERY },
      "campus-link": { navigatesTo: SSO },
    },
    elementsByUrl: { [SSO]: { "campus-link": { count: 0 }, "sso-submit": { count: 0 } } },
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.system, "ucpath");
    assert.equal(error.step, "sso-form");
    assert.match(error.detail, /SSO form never rendered/);
    return true;
  });
}

export async function missingUsername() {
  const { context, harness } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": {},
      "sso-username": { count: 0 },
      "sso-password": {},
    },
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.step, "credential-fill");
    assert.match(error.detail, /username field matched no element/);
    assert.match(error.detail, /ssousername/);
    return true;
  });
  assert.deepEqual(harness.filled(), [], "nothing may be typed into an unidentified page");
}

export async function duoTimeout() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": {},
      "sso-username": {},
      "sso-password": {},
      "stale-request": { count: 0 },
    },
    settlesTo: [],
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.step, "duo-clearance");
    assert.doesNotMatch(error.message, /fixture-value|fixture-user/);
    return true;
  });
}

export async function duoRefusal() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": { navigatesTo: DUO_PROMPT },
      "sso-username": {},
      "sso-password": {},
      "duo-refusal": { count: 1 },
    },
    settlesTo: [NEVER_SETTLES],
  });
  const settled: unknown = await Promise.race([
    ucpathLoginRecipe(context).then(() => "the recipe reported success", (error: unknown) => error),
    new Promise((resolve) => setTimeout(() => resolve("the recipe was still waiting"), 500)),
  ]);
  assert.ok(settled instanceof BrowserLoginError, `expected a refusal; got ${String(settled)}`);
  assert.equal(settled.step, "duo-clearance");
  assert.equal(settled.message, ERROR_CATALOG.DUO_TERMINAL_REFUSAL.text);
  assert.match(settled.message, /Duo refused/);
  assert.doesNotMatch(settled.message, /fixture-value|fixture-user/);
}

export async function duoStall() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": { navigatesTo: DUO_PROMPT },
      "sso-username": {},
      "sso-password": {},
      "stale-request": { count: 0 },
      "duo-refusal": { count: 0 },
    },
    settlesTo: [],
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.step, "duo-clearance");
    assert.match(error.message, /The Duo prompt never cleared/);
    assert.equal(error.message, ERROR_CATALOG.DUO_PROMPT_STALLED.text);
    return true;
  });
}

export async function sanitizedLandingDiagnosis() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO }, "campus-link": { count: 0 },
      "sso-submit": { navigatesTo: `${DUO_PROMPT}?token=private#private` },
      "sso-username": {}, "sso-password": {}, "stale-request": { count: 0 },
      "duo-refusal": { count: 0 },
    },
  });
  let observedTimeout = 0;
  context.page.waitForURL = async (_predicate, options) => {
    observedTimeout = options?.timeout ?? 0;
    throw new Error("fixture landing timeout with private detail");
  };
  context.page.title = async () => "Duo https://auth.example/?private#private";
  await assert.rejects(ucpathLoginRecipe({ ...context, acquisitionRemainingMs: () => 600 }), error => {
    assert.ok(error instanceof BrowserLandingStallError);
    assert.equal(error.code, "DUO_PROMPT_STALLED");
    assert.equal(error.host, "api-ce13a1a7.duosecurity.com");
    assert.equal(error.path, "/prompt/DA6QL3UFNF54WTIT1EQC");
    assert.equal(error.title, "Duo [URL]");
    assert.doesNotMatch(error.message, /private|token=/);
    assert.equal(observedTimeout, 300);
    return true;
  });
}

export async function boundedLandingDiagnosis() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO }, "campus-link": { count: 0 },
      "sso-submit": {}, "sso-username": {}, "sso-password": {},
    },
  });
  context.page.title = async () => await new Promise<string>(() => undefined);
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    await assert.rejects(ucpathLoginRecipe({ ...context, acquisitionRemainingMs: () => 150 }), error => {
      assert.ok(error instanceof BrowserLandingStallError);
      assert.equal(error.code, "LANDING_PROBE_UNAVAILABLE");
      assert.equal(error.title, "");
      return true;
    });
    assert.ok(timers.mock.calls.some(([, delay]) => delay === 50));
  } finally { timers.mockRestore(); }
}

export async function recoverStaleRequest() {
  const stale = `${SSO}?execution=private`;
  const { context, harness } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO }, "campus-link": { count: 0 },
      "sso-submit": { navigatesTo: stale }, "sso-username": {}, "sso-password": {},
      "stale-request": { count: 0 },
    },
    elementsByUrl: { [stale]: { "stale-request": { count: 1 } }, [UCPATH_APP]: NO_SIGN_IN_FORMS },
    settlesTo: [UCPATH_APP], cookiesByUrl: { [UCPATH_APP]: [PS_TOKEN] },
  });
  const originalWait = context.page.waitForURL.bind(context.page);
  let waits = 0;
  let remaining = 60_000;
  const waitBudgets: number[] = [];
  context.page.waitForURL = async (predicate, options) => {
    waitBudgets.push(options?.timeout ?? 0);
    if (waits++ === 0) {
      remaining = 45_000;
      return await new Promise<void>(() => undefined);
    }
    return originalWait(predicate, options);
  };
  let gates = 0;
  const originalGate = context.duoCeremony;
  const bounded = { ...context, acquisitionRemainingMs: () => remaining,
    duoCeremony: originalGate };
  bounded.duoCeremony = { withCeremony: async run => {
    gates += 1;
    return originalGate.withCeremony(run);
  } };
  assert.equal(await ucpathLoginRecipe(bounded), "logged-in");
  assert.equal(gates, 1);
  assert.deepEqual(waitBudgets, [59_000, 44_000]);
  assert.equal(harness.actions().filter(action => action === `goto:${UCPATH_PORTAL}`).length, 2);
  assert.equal(harness.actions().filter(action => action === "click:sso-submit").length, 2);
}

export async function rejectUnsafeRecovery() {
  for (const [stalled, remaining, code, canRecover] of [
    ["https://other.example/stale", 60_000, "SSO_FIRST_FACTOR_REJECTED", true],
    [SSO, 1_000, "SHIBBOLETH_STALE_REQUEST", true],
    [SSO, 60_000, "SHIBBOLETH_STALE_REQUEST", false],
  ] as const) {
    const { context, harness } = await contextFor({
      url: "about:blank",
      elements: {
        "portal-login": { navigatesTo: SSO }, "campus-link": { count: 0 },
        "sso-submit": { navigatesTo: stalled }, "sso-username": {}, "sso-password": {},
        "stale-request": { count: 1 },
      },
    });
    await assert.rejects(ucpathLoginRecipe({ ...context, acquisitionRemainingMs: () => remaining, claimStaleRequestRecovery: () => canRecover }), error => {
      assert.ok(error instanceof BrowserLandingStallError);
      assert.equal(error.code, code);
      return true;
    });
    assert.equal(harness.actions().filter(action => action === `goto:${UCPATH_PORTAL}`).length, 1);
  }
}

export async function staleRequestDiagnosis() {
  const { context, harness } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": {},
      "sso-username": {},
      "sso-password": {},
      "stale-request": { count: 1 },
    },
    settlesTo: [],
  });
  await assert.rejects(ucpathLoginRecipe(context), /Sign-in expired partway\. Run it again\./);
  assert.equal(harness.actions().filter(action => action === `goto:${UCPATH_PORTAL}`).length, 2);
}

export async function lingeringSsoForm() {
  const { context } = await contextFor({
    url: "about:blank",
    elements: {
      "portal-login": { navigatesTo: SSO },
      "campus-link": { count: 0 },
      "sso-submit": {},
      "sso-username": {},
      "sso-password": {},
    },
    elementsByUrl: { [UCPATH_APP]: { "peoplesoft-signon": { count: 0 } } },
    settlesTo: [UCPATH_APP],
    cookiesByUrl: { [UCPATH_APP]: [PS_TOKEN] },
  });
  await assert.rejects(ucpathLoginRecipe(context), (error: unknown) => {
    assert.ok(error instanceof BrowserLoginError);
    assert.equal(error.step, "verify-landing");
    assert.match(error.detail, /TritON SSO form is still present/);
    return true;
  });
}
