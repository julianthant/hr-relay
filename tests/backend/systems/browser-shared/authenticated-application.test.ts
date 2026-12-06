import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { assertAuthenticatedApplication, defineVerifiedLoginRecipe } from "../../../../src/backend/systems/browser-shared/authenticated-application.js";
import { BrowserLoginError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import type { SystemLoginContext } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import type { DuoCeremonyLeaseToken } from "../../../../src/workflow-kit/duo-ceremony-lease.js";
import { buildNodeFailureRecord } from "../../../../src/backend/runtime/execution/run-failure.js";
import { verifyCrmAuthenticatedApplication } from "../../../../src/backend/systems/crm/session.js";
import { projectFailureForOperator } from "../../../../src/models/trust/failure.js";
import { NodeIdSchema, TaskIdSchema } from "../../../../src/rules/identity/ids.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { verifyKualiAuthenticatedApplication } from "../../../../src/backend/systems/kuali/session.js";
import { verifyNewKronosAuthenticatedApplication } from "../../../../src/backend/systems/new-kronos/session.js";
import { isAuthenticatedUcpathAppUrl, isUcpathPostSsoLanding, verifyUcpathAuthenticatedApplication } from "../../../../src/backend/systems/ucpath/session.js";
import { createSystemSessionTestWorld } from "../../../support/helpers/backend/system-session-world.js";

const { CONFIG, NO_SIGN_IN_FORMS, contextFor } = createSystemSessionTestWorld();
const cases = [
  { system: "crm", host: "act-crm.my.site.com", path: "/hr/ONB_SearchOnboardings",
    verify: verifyCrmAuthenticatedApplication, cookies: [{ name: "sid", domain: "act-crm.my.site.com", value: "synthetic-session" }],
    legitimate: [CONFIG.urls.crm.prod.onboardingSearch, CONFIG.urls.crm.prod.onboardingHistory] },
  { system: "kuali", host: "ucsd.kualibuild.com", path: "/build/space/synthetic/actions",
    verify: verifyKualiAuthenticatedApplication, cookies: [],
    legitimate: [CONFIG.urls.kuali.prod.entry, "https://ucsd.kualibuild.com/app/api/v0/graphql"] },
  { system: "new-kronos", host: "ucsd-sso.prd.mykronos.com", path: "/wfd/home",
    verify: verifyNewKronosAuthenticatedApplication, cookies: [{ name: "kronosAuthToken", domain: "ucsd-sso.prd.mykronos.com", value: "synthetic-session" }],
    legitimate: [CONFIG.urls.newKronos.prod.entry, "https://ucsd-sso.prd.mykronos.com/wfd", "https://ucsd-sso.prd.mykronos.com/wfd/timekeeping#/timecard", "https://ucsd-sso.prd.mykronos.com/timekeeping#/timecard"] },
  { system: "ucpath", host: "ucphrprdpub.universityofcalifornia.edu", path: "/psc/ucphrprd/EMPLOYEE/HRMS/c/app",
    verify: verifyUcpathAuthenticatedApplication, cookies: [{ name: "PS_TOKEN", domain: "ucphrprdpub.universityofcalifornia.edu", value: "synthetic-session" }],
    legitimate: [CONFIG.urls.ucpath.prod.smartHr, CONFIG.urls.ucpath.prod.personProfile] },
] as const;

const elements = { ...NO_SIGN_IN_FORMS, "sso-username": { count: 0 }, "sso-password": { count: 0 },
  "kuali-app-chrome": { count: 1 } };

describe("authenticated application URL identity", () => {
  for (const fixture of cases) {
    const rejected = [
      ["unrelated query", `https://unrelated.invalid/?next=https://${fixture.host}${fixture.path}`],
      ["userinfo host text", `https://${fixture.host}@unrelated.invalid${fixture.path}`],
      ["lookalike suffix", `https://${fixture.host}.unrelated.invalid${fixture.path}`],
      ["subdomain", `https://unrelated.${fixture.host}${fixture.path}`],
      ["HTTP", `http://${fixture.host}${fixture.path}`],
      ["non-default port", `https://${fixture.host}:8443${fixture.path}`],
      ["wrong path with expected path in query", `https://${fixture.host}/unrelated?next=${fixture.path}`],
      ["malformed URL", `https://[invalid/?next=${fixture.host}${fixture.path}`],
    ];
    for (const [name, url] of rejected) {
      it(`${fixture.system} refuses ${name} despite retained positive application evidence`, async () => {
        const { context } = await contextFor({ url, elements, cookies: fixture.cookies }, undefined, fixture.system);
        const probe = await fixture.verify(context);
        assert.equal(probe.authenticated, false);
      });
    }
    for (const url of fixture.legitimate) {
      it(`${fixture.system} retains the evidenced application route ${new URL(url).pathname}`, async () => {
        const { context } = await contextFor({ url, elements, cookies: fixture.cookies }, undefined, fixture.system);
        assert.equal((await fixture.verify(context)).authenticated, true);
      });
    }
  }
  for (const [fixture, pathname] of [[cases[0], "/hr-other/app"], [cases[1], "/application/app"],
    [cases[1], "/build/spaces/synthetic"], [cases[2], "/wfd-other/home"],
    [cases[3], "/psc/ucphrprd/EMPLOYEE/HRMS-other/c/app"],
    [cases[3], "/psc/foreign/EMPLOYEE/HRMS/c/app"], [cases[3], "/other/psc/ucphrprd/EMPLOYEE/HRMS/c/app"],
    [cases[0], "/HR/ONB_SearchOnboardings"], [cases[1], "/APP/api/v0/graphql"],
    [cases[2], "/WFD/home"], [cases[3], "/psc/ucphrprd/employee/hrms/c/app"]] as const) {
    it(`${fixture.system} requires the evidenced path-segment boundary ${pathname}`, async () => {
      const { context } = await contextFor({ url: `https://${fixture.host}${pathname}`, elements, cookies: fixture.cookies }, undefined, fixture.system);
      assert.equal((await fixture.verify(context)).authenticated, false);
    });
  }
  it("keeps the exact HTTPS public UCPath portal a wait target only", () => {
    assert.equal(isUcpathPostSsoLanding("https://ucpath.universityofcalifornia.edu/"), true);
    assert.equal(isAuthenticatedUcpathAppUrl("https://ucpath.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/app"), false);
    for (const url of ["https://unrelated.invalid/?next=universityofcalifornia.edu", "https://ucpath.universityofcalifornia.edu.unrelated.invalid/",
      "http://ucpath.universityofcalifornia.edu/", "https://ucpath.universityofcalifornia.edu:8443/"]) {
      assert.equal(isUcpathPostSsoLanding(url), false);
    }
  });

  it("stores a refused CRM sign-in with the check and the page origin and path", async () => {
    const { context } = await contextFor({
      url: "https://act-crm.my.site.com/login?EMPLID=10456712#frag-canary",
      elements,
      cookies: [],
    }, undefined, "crm");
    let refusal: unknown;
    try {
      await assertAuthenticatedApplication("crm", context, verifyCrmAuthenticatedApplication);
    } catch (error) {
      refusal = error;
    }
    assert.ok(refusal instanceof BrowserLoginError);
    const taskId = TaskIdSchema.parse("crm/read-onboarding-record");
    const failure = buildNodeFailureRecord({ writes: [], run: QUEUED_RUN,
      failureId: "10000000-0000-4000-8000-000000000007", nodeId: NodeIdSchema.parse("searching"), taskId,
      error: new TaskError(taskId, refusal.code, refusal.message, { cause: refusal }),
      occurredAt: "2026-08-29T08:00:00.000Z" });
    assert.equal(failure.debug?.signInRefusal?.check, "application-route");
    assert.equal(failure.debug?.signInRefusal?.system, "crm");
    assert.equal(failure.debug?.signInRefusal?.pageOrigin, "https://act-crm.my.site.com");
    assert.equal(failure.debug?.signInRefusal?.pagePath, undefined);
    assert.equal(projectFailureForOperator(failure).summary, "Relay could not verify that CRM reached a stable signed-in page.");
    const stored = JSON.stringify(failure);
    assert.equal(stored.includes("10456712"), false);
    assert.equal(stored.includes("frag-canary"), false);
  });

  it("names evidence-system when the probe names a different system", async () => {
    const { context } = await contextFor({
      url: "https://act-crm.my.site.com/hr/ONB_SearchOnboardings",
      elements,
      cookies: [],
    }, undefined, "crm");
    let refusal: unknown;
    try {
      await assertAuthenticatedApplication("crm", context, async () => ({
        authenticated: true,
        evidence: { system: "kuali", url: context.page.url(), positive: "other system", negative: "other system" },
      }));
    } catch (error) {
      refusal = error;
    }
    assert.ok(refusal instanceof BrowserLoginError);
    assert.equal(refusal.check, "evidence-system");
    const taskId = TaskIdSchema.parse("crm/read-onboarding-record");
    const failure = buildNodeFailureRecord({ writes: [], run: QUEUED_RUN,
      failureId: "10000000-0000-4000-8000-000000000007", nodeId: NodeIdSchema.parse("searching"), taskId,
      error: new TaskError(taskId, refusal.code, refusal.message, { cause: refusal }),
      occurredAt: "2026-08-29T08:00:00.000Z" });
    assert.equal(failure.debug?.signInRefusal?.check, "evidence-system");
    assert.equal(failure.debug?.signInRefusal?.pageOrigin, "https://act-crm.my.site.com");
    assert.equal(failure.debug?.signInRefusal?.pagePath, "/hr/ONB_SearchOnboardings");
    assert.equal(JSON.stringify(failure).includes("kuali"), false);
  });
});

describe("verified login recipe after navigation", () => {
  const evidence = { system: "crm", url: "https://act-crm.my.site.com/hr/ONB_SearchOnboardings", positive: "fixture ready", negative: "fixture no sign-in" } as const;
  const config = { ...CONFIG, timeouts: { ...CONFIG.timeouts, navigationMs: 60 } };
  function world(input: Readonly<{ authenticated: (probe: number) => boolean; formVisible?: boolean; ceremony: () => Promise<void> }>) {
    const seen = { leases: 0, recorded: 0, probes: 0 };
    const page = { url: () => "https://sso.fixture.invalid/redirect", on: () => undefined, off: () => undefined, mainFrame: () => undefined,
      locator: () => ({ count: async () => input.formVisible === true ? 1 : 0 }) };
    const context = { assertCurrent: () => undefined, page, config, recordEvidence: () => { seen.recorded++; },
      duoCeremony: { withCeremony: async (run: (token: DuoCeremonyLeaseToken) => Promise<unknown>) => { seen.leases++; return run({} as DuoCeremonyLeaseToken); } },
    } as unknown as SystemLoginContext;
    const recipe = defineVerifiedLoginRecipe({ system: "crm", navigate: async () => undefined, ceremony: input.ceremony,
      verify: async () => input.authenticated(++seen.probes) ? { authenticated: true, evidence }
        : { authenticated: false, observedUrl: page.url(), reason: "fixture login required", check: "application-route" } });
    return { seen, run: () => recipe(context) };
  }

  it("passes through a shared SSO session that lands after navigation without taking the Duo lease", async () => {
    const { seen, run } = world({ authenticated: probe => probe >= 3, ceremony: async () => { throw new Error("no ceremony expected"); } });
    assert.equal(await run(), "already-authenticated");
    assert.equal(seen.leases, 0);
    assert.equal(seen.recorded, 1);
  });

  it("goes to the ceremony at once when a sign-in form is already visible", async () => {
    let signedIn = false;
    const { seen, run } = world({ authenticated: () => signedIn, formVisible: true, ceremony: async () => { signedIn = true; } });
    assert.equal(await run(), "logged-in");
    assert.equal(seen.leases, 1);
    assert.equal(seen.probes, 3, "the start probe, one settle probe, then the post-ceremony proof");
  });

  it("keeps waiting past an idle intermediate page and never treats the budget as authenticated", async () => {
    const { seen, run } = world({ authenticated: () => false, ceremony: async () => { throw new Error("sign-in form never appeared"); } });
    await assert.rejects(run(), /sign-in form never appeared/);
    assert.ok(seen.probes > 2, "an idle page does not end the settle");
    assert.equal(seen.leases, 1);
    assert.equal(seen.recorded, 0);
  });
});

describe("Duo landing provenance", () => {
  const DUO = "https://api-fixture.duosecurity.com/frame/v4/auth/prompt";
  const config = { ...CONFIG, timeouts: { ...CONFIG.timeouts, navigationMs: 400 } };
  // Each hop is a main-frame navigation request; only the last one commits, as an HTTP redirect chain does.
  function redirectedTo(hops: readonly string[]) {
    const listeners = new Map<string, Set<(value: unknown) => void>>();
    let current = "about:blank";
    const mainFrame = { url: () => current };
    const emit = (event: string, value: unknown) => { for (const listener of listeners.get(event) ?? []) listener(value); };
    const page = { url: () => current, mainFrame: () => mainFrame, locator: () => ({ count: async () => 0 }),
      on: (event: string, listener: (value: unknown) => void) => { listeners.set(event, new Set([...listeners.get(event) ?? [], listener])); },
      off: (event: string, listener: (value: unknown) => void) => { listeners.get(event)?.delete(listener); } };
    let probes = 0, probesAtCeremony = 0;
    const context = { assertCurrent: () => undefined, page, config, recordEvidence: () => undefined,
      duoCeremony: { withCeremony: async (run: (token: DuoCeremonyLeaseToken) => Promise<unknown>) => run({} as DuoCeremonyLeaseToken) },
    } as unknown as SystemLoginContext;
    const recipe = defineVerifiedLoginRecipe({ system: "crm",
      navigate: async () => {
        for (const hop of [...hops, DUO]) emit("request", { isNavigationRequest: () => true, frame: () => mainFrame, url: () => hop });
        current = DUO;
        emit("framenavigated", mainFrame);
      },
      ceremony: async () => { probesAtCeremony = probes; throw new Error("fixture ceremony"); },
      verify: async () => { probes++; return { authenticated: false, observedUrl: current, reason: "fixture login required", check: "application-route" }; } });
    return async () => { await assert.rejects(recipe(context), /fixture ceremony/u); return probesAtCeremony; };
  }

  it("admits Duo redirected straight from a configured application route", async () => {
    assert.equal(await redirectedTo([CONFIG.urls.crm.prod.entry])(), 2, "the start probe and one settle probe, then the ceremony");
  });

  it("refuses Duo when an unrelated origin's redirect sits between the application and Duo", async () => {
    assert.ok(await redirectedTo([CONFIG.urls.crm.prod.entry, "https://unrelated.fixture.invalid/hop"])() > 2,
      "the unproved landing waits out the navigation budget");
  });
});
