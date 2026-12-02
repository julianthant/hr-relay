// @vitest-environment jsdom
import { profileActivationResponse } from "../../../support/helpers/dashboard/shared-profile-cookie-tabs.js";
import { z } from "zod";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, vi } from "vitest";
import { createServedOnboardingPort, duoMethodLabels, duoMethodPresentation, duoSummary, signInProblems, useDuoBrowser, usePublicProfileSession, useServedDuoSetup, validateOnboarding } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { PROFILE_PENDING_WAITS, type ProfileOnboardingMethodState } from "../../../../src/models/profiles/public-profile.js";

describe("onboarding validation", () => {
  const details = { firstName: "Alex", lastName: "Rivera", email: "alex.rivera@ucsd.edu", password: "Relay-demo-42", ucpathUsername: "alex-sso", ucpathPassword: "ucpath-demo-42" };
  it("validates every signup field and accepts only UCSD email", () => {
    assert.deepEqual(Object.keys(validateOnboarding("signup", { firstName: " ", lastName: "", email: "alex@fixture-mail.example.org", password: "short" })), ["firstName", "lastName", "ucpathUsername", "ucpathPassword", "email", "password"]);
    assert.deepEqual(validateOnboarding("signup", details), {});
    for (const email of ["alex@ucsd.edu.evil", "a@b@ucsd.edu", "a b@ucsd.edu"]) assert.ok(validateOnboarding("login", { ...details, email }).email);
  });
  it("summarises each confirmed Duo method on its own", () => {
    assert.equal(duoSummary({ key: true }), "Security key ready");
    assert.equal(duoSummary({ key: false }), "Security key not added");
  });
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
it("uses the served profile client and holds no local Duo confirmation", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async (url, init) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(typeof init?.body === "string" ? init.body : "null") });
    return Response.json({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
  } });
  const settled: unknown[] = [];
  const served = createServedOnboardingPort(client, value => { settled.push(value); });
  const details = { firstName: "Fixture", lastName: "Operator", email: "fixture@ucsd.edu", password: "disposable-fixture-password", ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password" };
  assert.deepEqual(await served.submit("login", details), { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
  assert.deepEqual(requests, [{ path: "/api/v1/profile/sign-in", body: { email: details.email, password: details.password } }]);
  assert.equal(settled.length, 1);
  assert.equal("confirm" in served, false);
});

it("reports an error rather than opening a window when there is no setup operation", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), open = vi.spyOn(window, "open").mockReturnValue(null);
  let browser!: ReturnType<typeof useDuoBrowser>;
  function Probe() { browser = useDuoBrowser(undefined, createServedOnboardingPort(createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async () => { throw new Error("not called"); } }), () => {})); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await browser.open(); });
    assert.equal(open.mock.calls.length, 0); assert.equal(browser.status, "error");
  } finally { await act(async () => root.unmount()); open.mockRestore(); host.remove(); }
});

it("ignores superseded session reads and login settlements after logout or unmount", async () => {
  const replies: ((response: Response) => void)[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: () => new Promise<Response>(resolve => { replies.push(resolve); }) });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const details = { firstName: "Fixture", lastName: "Operator", email: "fixture@ucsd.edu", password: "disposable-fixture-password", ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password" };
  try {
    await act(async () => root.render(createElement(Probe)));
    let login!: ReturnType<typeof session.port.submit>, logout!: Promise<void>;
    await act(async () => { login = session.port.submit("login", details); });
    await act(async () => { logout = session.logout(); });
    await act(async () => { replies[2](Response.json({ state: "signed-out" })); await logout; });
    await act(async () => { replies[1](Response.json({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" })); await assert.rejects(login);
      replies[0](Response.json({ state: "cancelling", operationId: "00000000-0000-4000-8000-000000000001" })); });
    assert.deepEqual(session.state, { state: "signed-out" });
    await act(async () => { login = session.port.submit("login", details); });
    await act(async () => root.unmount());
    await act(async () => { replies[3](Response.json({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" })); await assert.rejects(login); });
    assert.deepEqual(session.state, { state: "signed-out" });
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("takes status updates of the pending log out and ignores another operation's", async () => {
  vi.useFakeTimers();
  const operationId = "00000000-0000-4000-8000-000000000001", counts = { runs: 1, writes: 0, duo: 0, artifacts: 2, children: 0, commands: 0 };
  const reads = [{ state: "cancelling", operationId }, { state: "cancelling", operationId, busyCounts: counts },
    { state: "cancelling", operationId: "00000000-0000-4000-8000-000000000009" }, { state: "signed-out" }];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async () => Response.json(reads.length > 1 ? reads.shift() : reads[0]) });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.deepEqual(session.state, { state: "cancelling", operationId });
    await tick();
    assert.deepEqual(session.state, { state: "cancelling", operationId, busyCounts: counts });
    await tick();
    assert.deepEqual(session.state, { state: "cancelling", operationId, busyCounts: counts });
    await tick();
    assert.deepEqual(session.state, { state: "signed-out" });
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("keeps a counted log out refusal across a stale read and settles its pending log out", async () => {
  vi.useFakeTimers();
  const operationId = "00000000-0000-4000-8000-000000000001", counts = { runs: 1, writes: 0, duo: 0, artifacts: 0, children: 0, commands: 0 };
  const blocked = { state: "refused", code: "PROFILE_LOGOUT_BLOCKED", busyCounts: counts };
  const reads = [blocked, { state: "refused", code: "PROFILE_SESSION_STALE" }, { state: "cancelling", operationId, busyCounts: counts }, { state: "signed-out" }];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async () => Response.json(reads.length > 1 ? reads.shift() : reads[0]) });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.deepEqual(session.state, blocked);
    await tick();
    assert.deepEqual(session.state, blocked);
    await tick();
    assert.deepEqual(session.state, { state: "cancelling", operationId, busyCounts: counts });
    await tick();
    assert.deepEqual(session.state, { state: "signed-out" });
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

describe("a pending log out across every reply it can meet", () => {
  const operationId = "00000000-0000-4000-8000-000000000001", counts = { runs: 1, writes: 0, duo: 0, artifacts: 2, children: 0, commands: 0 };
  const pendingLogout = { state: "cancelling", operationId, busyCounts: counts };
  const details = { firstName: "Fixture", lastName: "Operator", email: "fixture@ucsd.edu", password: "disposable-fixture-password", ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password" };
  // reply to a sign-in while the log out is pending -> the sign-in line the form shows beside the log out wait
  it.each([
    ["PROFILE_TRANSITION_BLOCKED", { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts: { ...counts, artifacts: 0 } }, /waits until the other profile logs out/u],
    ["PROFILE_SIGN_IN_REFUSED", { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" }, /Wrong email or password/u],
    ["PROFILE_DUO_REENROL_BUSY", { state: "refused", code: "PROFILE_DUO_REENROL_BUSY" }, /./u],
    ["PROFILE_LOGOUT_BLOCKED", { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, undefined],
    ["PROFILE_SESSION_STALE", { state: "refused", code: "PROFILE_SESSION_STALE" }, undefined],
  ] as const)("keeps the log out and its counts after %s until a terminal read", async (code, reply, signInLine) => {
    vi.useFakeTimers();
    const reads: unknown[] = [pendingLogout, { state: "refused", code: "PROFILE_SESSION_STALE" }, { state: "cancelling", operationId }, { state: "signed-out", signUpRequired: false }];
    const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => Response.json(new URL(url).pathname.endsWith("/sign-in")
      ? reply : reads.length > 1 ? reads.shift() : reads[0]) });
    const host = document.createElement("div"), root = createRoot(host);
    let session!: ReturnType<typeof usePublicProfileSession>;
    function Probe() { session = usePublicProfileSession(client, true); return null; }
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    try {
      await act(async () => root.render(createElement(Probe)));
      await act(async () => { await session.port.submit("login", details); });
      for (const step of [`after ${code}`, "after a stale read", "after a countless status"]) {
        assert.deepEqual(session.state, pendingLogout, step);
        const lines = signInProblems(session.state, false, session.signInRefusal);
        assert.match(lines.problem ?? "", /1 run, 2 artifacts/u, step);
        if (signInLine === undefined) assert.equal(lines.signInProblem, undefined, step); else assert.match(lines.signInProblem ?? "", signInLine, step);
        if (step !== "after a countless status") await tick();
      }
      await tick();
      assert.deepEqual(session.state, { state: "signed-out", signUpRequired: false });
      assert.equal(session.signInRefusal, undefined);
    } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
  });
});

it.each([...PROFILE_PENDING_WAITS.logout])("asks a held log out again through %s, keeping its counts, until it settles", async code => {
  vi.useFakeTimers();
  const blocked = { state: "refused", code: "PROFILE_LOGOUT_BLOCKED", busyCounts: { runs: 1, writes: 0, duo: 0, artifacts: 2, children: 0, commands: 0 } };
  const retries: unknown[] = [{ state: "refused", code }, { state: "signed-out", signUpRequired: false }], paths: string[] = [];
  // The served read reports the held log out; each such read is followed by asking again.
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    if (path.endsWith("/state")) return Response.json(blocked, { status: 409 });
    const reply = retries.shift();
    return Response.json(reply, { status: retries.length === 0 ? 200 : 409 });
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.deepEqual(session.state, blocked);
    await tick();
    assert.deepEqual(session.state, blocked);
    await tick();
    assert.deepEqual(session.state, { state: "signed-out", signUpRequired: false });
    assert.deepEqual(paths.filter(path => path.endsWith("/logout")).length, 2);
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("asks a refused log out again while the session reads active, until it settles", async () => {
  vi.useFakeTimers();
  const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000003", epoch: 2, duoState: "ready" };
  // A log out that met a Duo switch draining in another tab is refused before its hold, so the session still reads active.
  const logouts: unknown[] = [{ state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, { state: "signed-out", signUpRequired: false }], paths: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    if (path.endsWith("/state")) return Response.json(active);
    const reply = logouts.shift();
    return Response.json(reply, { status: logouts.length === 0 ? 200 : 409 });
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(session.state?.state, "active");
    await act(async () => { await session.logout(); });
    assert.deepEqual(session.state, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" });
    await tick();
    assert.deepEqual(session.state, { state: "signed-out", signUpRequired: false });
    assert.equal(paths.filter(path => path.endsWith("/logout")).length, 2);
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it.each(["the page is gone", "a newer sign-in started"] as const)("sends no log out for a held read that settles after %s", async superseded => {
  vi.useFakeTimers();
  const blocked = { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, paths: string[] = [];
  const deferred = Promise.withResolvers<Response>(), never = Promise.withResolvers<Response>();
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    if (path.endsWith("/sign-in")) return never.promise;
    return path.endsWith("/state") && ++reads === 2 ? deferred.promise : Response.json(blocked, { status: 409 });
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>, mounted = true;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(reads, 2);
    if (superseded === "the page is gone") { await act(async () => root.unmount()); mounted = false; }
    else await act(async () => { void session.port.submit("login", { firstName: "", lastName: "", email: "fixture@ucsd.edu", password: "disposable-fixture-password" }).catch(() => undefined); });
    await act(async () => { deferred.resolve(Response.json(blocked, { status: 409 })); await vi.advanceTimersByTimeAsync(0); });
    assert.equal(paths.some(path => path.endsWith("/logout")), false);
  } finally { if (mounted) await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("never carries selected public-session authority into a replacement client", async () => {
  const response = Promise.withResolvers<Response>();
  const a = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async () => Response.json({ state: "active",
    profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready" }) });
  const b = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: () => response.promise });
  const host = document.createElement("div"), root = createRoot(host);
  const seen: ReturnType<typeof usePublicProfileSession>["state"][] = [];
  function Probe({ client }: { client: typeof a }) { seen.push(usePublicProfileSession(client, true).state); return null; }
  try {
    await act(async () => root.render(createElement(Probe, { client: a })));
    assert.equal(seen.at(-1)?.state, "active");
    const boundary = seen.length;
    await act(async () => root.render(createElement(Probe, { client: b })));
    assert.ok(seen.slice(boundary).every(state => state === undefined));
    await act(async () => { response.resolve(Response.json({ state: "signed-out" })); });
    assert.deepEqual(seen.at(-1), { state: "signed-out" });
  } finally { await act(async () => root.unmount()); host.remove(); }
});


const draftMethod = (state: "idle" | "pending" | "complete" | "unknown" = "idle"): ProfileOnboardingMethodState => ({ state,
  ceremonyObserved: state === "complete", portalAccepted: state === "complete", operatorConfirmed: state === "complete", exactCredentialRequestObserved: false });
const onboardingDraft = () => ({ browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
  profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const, methods: { key: draftMethod() } });

it("served Open Duo dispatches the owned portal command without opening a local demo", async () => {
  const draft = onboardingDraft(), calls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    calls.push(new URL(url).pathname); return Response.json(draft);
  } });
  const host = document.createElement("div"), root = createRoot(host);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  let setup!: ReturnType<typeof useServedDuoSetup>;
  function Probe() { setup = useServedDuoSetup(createServedOnboardingPort(client, () => {}, draft)); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { setup.open(false); });
    assert.equal(open.mock.calls.length, 0);
    assert.deepEqual(calls, ["/api/v1/profile/onboarding/duo/portal"]);
    assert.deepEqual(setup.methods, { key: false });
  } finally { await act(async () => root.unmount()); open.mockRestore(); host.remove(); }
});

it("signup can only settle a draft, never a premature active session", async () => {
  const settled: unknown[] = [];
  let value: unknown = onboardingDraft();
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () => profileActivationResponse(value) });
  const served = createServedOnboardingPort(client, state => settled.push(state));
  const details = { firstName: "Test", lastName: "Operator", email: "test@example.invalid", password: "synthetic-test-password", ucpathUsername: "test-sso", ucpathPassword: "synthetic-ucpath-password" };
  assert.equal((await served.submit("signup", details)).state, "onboarding");
  value = { state: "active", profileId: onboardingDraft().profileId, epoch: 1, duoState: "ready" };
  await assert.rejects(served.submit("signup", details));
  assert.equal(settled.length, 1);
});

it("served Duo keeps partial completion and unknown custody under server authority", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  let draft = onboardingDraft(), calls = 0;
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () => { calls++; return Response.json(draft); } });
  let setup!: ReturnType<typeof useServedDuoSetup>;
  function Probe() { setup = useServedDuoSetup(createServedOnboardingPort(client, () => {}, draft)); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await setup.start("key"); });
    assert.equal(calls, 1); assert.deepEqual(setup.methods, { key: false });
    draft = { ...draft, methods: { key: { ...draftMethod("unknown"), attemptId: "00000000-0000-4000-8000-000000000003" } } };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "duo-methods", key: true } })); });
    assert.equal(calls, 1); assert.deepEqual(setup.methods, { key: false });
  } finally { await act(async () => root.unmount()); }
});

it("draft commands reject foreign operation settlements and cancel through the scoped port", async () => {
  const draft = onboardingDraft(), settled: unknown[] = [], calls: string[] = [];
  let foreign = true;
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    calls.push(new URL(url).pathname);
    return Response.json(foreign ? { ...draft, operationId: "00000000-0000-4000-8000-000000000003" } : { state: "signed-out" });
  } });
  const served = createServedOnboardingPort(client, value => settled.push(value), draft);
  await assert.rejects(served.start("key")); assert.equal(settled.length, 0);
  foreign = false;
  assert.deepEqual(await served.cancel(), { state: "signed-out" });
  assert.deepEqual(calls, ["/api/v1/profile/onboarding/duo/start", "/api/v1/profile/onboarding/cancel"]);
});


it("exact-attempt cancellation preserves the other method and rejects premature activation", async () => {
  const attemptId = "00000000-0000-4000-8000-000000000003";
  const draft = { ...onboardingDraft(), methods: { key: { ...draftMethod("pending"), attemptId } } };
  let activate = false;
  const requests: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(z.string().parse(init?.body)));
    return Response.json(activate ? { state: "active", profileId: draft.profileId, epoch: 1, duoState: "ready" }
      : { ...draft, methods: { key: { ...draftMethod("unknown"), attemptId } } });
  } });
  const settled: unknown[] = [], served = createServedOnboardingPort(client, state => settled.push(state), draft);
  const result = await served.cancelDuo("key", attemptId);
  assert.equal(result.state, "onboarding");
  if (result.state === "onboarding") assert.equal(result.methods.key.state, "unknown");
  assert.deepEqual(requests, [{ operationId: draft.operationId, method: "key", attemptId }]);
  activate = true;
  await assert.rejects(served.confirmDuo({ operationId: draft.operationId, profileId: draft.profileId, method: "key", attemptId, generation: 0, authorityScope: undefined }));
  assert.equal(settled.length, 1);
});


it("served Open Duo uses the portal owner without starting capture", async () => {
  const host = document.createElement("div"), root = createRoot(host), open = vi.spyOn(window, "open").mockReturnValue(null);
  const draft = onboardingDraft(); let calls = 0;
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () => { calls++; return Response.json(draft); } });
  let setup!: ReturnType<typeof useServedDuoSetup>;
  function Probe() { setup = useServedDuoSetup(createServedOnboardingPort(client, () => {}, draft)); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => setup.open(false));
    assert.equal(open.mock.calls.length, 0); assert.equal(calls, 1);
    assert.deepEqual(setup.methods, { key: false });
    await act(async () => setup.open(true));
    assert.equal(calls, 2); assert.equal(open.mock.calls.length, 0);
  } finally { await act(async () => root.unmount()); open.mockRestore(); }
});


it("confirmation retains the displayed attempt and rejects replacement, expiry, method and owner generations", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const firstAttempt = "00000000-0000-4000-8000-000000000003", secondAttempt = "00000000-0000-4000-8000-000000000004";
  let draft = { ...onboardingDraft(), methods: { key: { ...draftMethod("pending"), attemptId: firstAttempt } } };
  let authorityScope = {}, signedOut = false;
  const requests: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(z.string().parse(init?.body))); return Response.json(draft);
  } });
  let setup!: ReturnType<typeof useServedDuoSetup>;
  function Probe() { setup = useServedDuoSetup(signedOut ? undefined : { ...createServedOnboardingPort(client, () => {}, draft), authorityScope }); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    const oldConfirm = setup.confirm.bind(setup);
    let displayed!: Awaited<ReturnType<typeof setup.start>>;
    await act(async () => { displayed = await setup.start("key"); });
    assert.ok(displayed); assert.equal(displayed.attemptId, firstAttempt);
    await act(async () => { await setup.start("key"); });
    assert.equal(setup.matchesConfirmation(displayed), false);
    await act(async () => oldConfirm(displayed!)); assert.equal(requests.length, 0);
    draft = { ...draft, methods: { ...draft.methods, key: { ...draft.methods.key, attemptId: secondAttempt } } };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => oldConfirm(displayed!)); assert.equal(requests.length, 0);
    assert.equal(setup.matchesConfirmation(displayed), false);
    let replacement!: Awaited<ReturnType<typeof setup.start>>;
    await act(async () => { replacement = await setup.start("key"); }); assert.ok(replacement);
    authorityScope = {};
    await act(async () => root.render(createElement(Probe)));
    await act(async () => oldConfirm(replacement!)); assert.equal(requests.length, 0);
    await act(async () => { replacement = await setup.start("key"); }); assert.ok(replacement);
    draft = { ...draft, methods: { ...draft.methods, key: { ...draftMethod("unknown"), attemptId: secondAttempt } } };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => oldConfirm(replacement!)); assert.equal(requests.length, 0);
    draft = { ...draft, operationId: "00000000-0000-4000-8000-000000000005", methods: { ...draft.methods, key: { ...draftMethod("pending"), attemptId: secondAttempt } } };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => oldConfirm(displayed!)); assert.equal(requests.length, 0);
    await act(async () => { replacement = await setup.start("key"); }); assert.ok(replacement);
    await act(async () => setup.dismissConfirmation(replacement!));
    await act(async () => oldConfirm(replacement!)); assert.equal(requests.length, 0);
    await act(async () => { replacement = await setup.start("key"); }); assert.ok(replacement);
    await act(async () => setup.confirm(replacement!));
    assert.deepEqual(requests, [{ operationId: replacement.operationId, method: "key", attemptId: secondAttempt, operatorConfirmed: true }]);
    signedOut = true;
    await act(async () => root.render(createElement(Probe)));
    await act(async () => oldConfirm(replacement!)); assert.equal(requests.length, 1);
    await act(async () => root.unmount());
    await act(async () => oldConfirm(replacement!)); assert.equal(requests.length, 1);
  } finally { await act(async () => root.unmount()); }
});

it("focuses a distinct-window opener and tolerates a missing opener", async () => {
  const host = document.createElement("div"), frame = document.createElement("iframe");
  document.body.append(host, frame);
  const child = frame.contentWindow;
  assert.ok(child);
  assert.equal(child instanceof Window, false);
  const focus = vi.spyOn(child, "focus").mockImplementation(() => {});
  const prior = Object.getOwnPropertyDescriptor(window, "opener");
  const root = createRoot(host);
  let setup!: ReturnType<typeof useServedDuoSetup>;
  function Probe() { setup = useServedDuoSetup(); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    Object.defineProperty(window, "opener", { configurable: true, value: child });
    setup.returnToParent();
    assert.equal(focus.mock.calls.length, 1);
    Object.defineProperty(window, "opener", { configurable: true, value: null });
    setup.returnToParent();
    assert.equal(focus.mock.calls.length, 1);
  } finally {
    if (prior) Object.defineProperty(window, "opener", prior);
    else Reflect.deleteProperty(window, "opener");
    await act(async () => root.unmount());
    vi.restoreAllMocks(); host.remove(); frame.remove();
  }
});


for (const recovery of ["same", "foreign-operation", "foreign-profile", "signed-out", "refused", "stale", "network", "logout", "unmount"] as const) it(`reopen refreshes unavailable authority before show and rejects ${recovery} drift`, async () => {
  vi.useFakeTimers();
  const draft = { ...onboardingDraft(), methods: { key: { ...draftMethod("unknown"), attemptId: "00000000-0000-4000-8000-000000000003" } } };
  const paths: string[] = [];
  const refresh = Promise.withResolvers<Response>();
  let reads = 0, signups = 0;
  let polled: unknown = draft;
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    if (path.endsWith("/logout")) return Response.json({ state: "signed-out" });
    if (path.endsWith("/sign-up") && ++signups === 1 && recovery === "stale") return Response.json({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" });
    if (path.endsWith("/state")) {
      reads++;
      if (reads === 1) return Response.json(draft);
      if (reads === 2) throw new Error("synthetic offline");
      return reads === 3 ? refresh.promise : Response.json(polled);
    }
    return path.endsWith("/sign-up") ? profileActivationResponse(draft) : Response.json(draft);
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>, browser!: ReturnType<typeof useDuoBrowser>;
  function Probe() {
    session = usePublicProfileSession(client, true);
    browser = useDuoBrowser(session.port.onboarding?.operationId, session.port);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(session.failure, true);
    const staleShow = session.port.showBrowser.bind(session.port);
    let opened!: Promise<void>;
    await act(async () => { opened = browser.open(); });
    assert.equal(reads, 3);
    assert.equal(paths.some(path => path.endsWith("/browser")), false);
    if (recovery === "logout") await act(async () => session.logout());
    if (recovery === "unmount") await act(async () => root.unmount());
    const response = recovery === "foreign-operation" ? { ...draft, operationId: "00000000-0000-4000-8000-000000000004" }
      : recovery === "foreign-profile" ? { ...draft, profileId: "00000000-0000-4000-8000-000000000004" }
      : recovery === "signed-out" ? { state: "signed-out" }
      : recovery === "refused" ? { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }
      : recovery === "stale" ? { state: "refused", code: "PROFILE_SESSION_STALE" } : draft;
    await act(async () => { if (recovery === "network") refresh.reject(new Error("synthetic offline")); else refresh.resolve(Response.json(response)); await opened; });
    const shows = paths.filter(path => path.endsWith("/browser"));
    assert.equal(shows.length, recovery === "same" ? 1 : 0);
    assert.equal(paths.some(path => /\/(start|confirm|cancel)$/.test(path)), false);
    if (recovery === "same") {
      assert.equal(session.failure, false);
      assert.deepEqual(session.port.onboarding?.methods.key, draft.methods.key);
      await assert.rejects(staleShow());
      polled = { state: "active", profileId: draft.profileId, epoch: 1, duoState: "ready" };
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      assert.equal(session.state?.state, "active");
    } else if (!["logout", "unmount"].includes(recovery)) {
      if (["stale", "signed-out"].includes(recovery)) {
        assert.equal(session.failure, false);
        assert.equal(session.state?.state, "signed-out");
        assert.equal(session.port.onboarding, undefined);
      } else assert.equal(session.failure, true);
    }
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); host.remove(); }
});

for (const source of ["action", "poll"] as const) it(`keeps polling and permits exact Reopen after a closure failure from ${source}`, async () => {
  vi.useFakeTimers();
  const draft = onboardingDraft(), paths: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async (url, options) => {
    const path = new URL(url).pathname; paths.push(path);
    if (path.endsWith("/reopen")) {
      const body = options?.body; assert.ok(typeof body === "string");
      assert.deepEqual(JSON.parse(body), { operationId: draft.operationId, generation: 1 });
      return Response.json({ ...draft, browser: { state: "open", generation: 2 } });
    }
    return Response.json(paths.length === 1 ? draft : { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    const previousShow = session.port.showBrowser.bind(session.port);
    await act(async () => { if (source === "action") await session.port.showBrowser(); else await vi.advanceTimersByTimeAsync(1000); });
    assert.deepEqual(session.state, { ...draft, browser: { state: "failed", generation: 1, code: "DUO_SETUP_STOP_FAILED" } });
    assert.equal(session.port.unavailable, true);
    await assert.rejects(previousShow(), /ONBOARDING_SCOPE_REPLACED/);
    for (const action of [() => session.port.openPortal(), () => session.port.complete(), () => session.port.cancel(), () => session.port.start("key")]) {
      await assert.rejects(action(), /ONBOARDING_SCOPE_REPLACED/);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(paths.length, 3, "closure failure must not suspend status reads");
    await act(async () => { await session.port.reopenBrowser(); });
    assert.equal(session.port.unavailable, false);
    assert.equal(session.port.onboarding?.browser.generation, 2);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); host.remove(); }
});

for (const code of ["PROFILE_LOGOUT_BLOCKED", "PROFILE_SIGN_IN_REFUSED", "BROWSER_CLOSURE_UNPROVED"] as const) it(`scopes login unavailability and session recovery to closure uncertainty after ${code}`, async () => {
  vi.useFakeTimers();
  const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready", epoch: 1 };
  const reads = [{ state: "refused", code }, { state: "signed-out", signUpRequired: false }, { state: "signed-out", signUpRequired: false }, onboardingDraft(), active];
  const paths: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    return Response.json(path.endsWith("/sign-in") ? { state: "refused", code } : reads[Math.min(paths.filter(value => value.endsWith("/state")).length, reads.length) - 1]);
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const details = { firstName: "Fixture", lastName: "Operator", email: "fixture@ucsd.edu", password: "disposable-fixture-password", ucpathUsername: "fixture@ucsd.edu", ucpathPassword: "disposable-fixture-password" };
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.deepEqual(session.state, { state: "refused", code });
    const closure = code === "BROWSER_CLOSURE_UNPROVED";
    assert.equal(session.port.unavailable, closure);
    if (closure) await assert.rejects(session.port.submit("login", details), /ONBOARDING_SCOPE_REPLACED/);
    else await act(async () => { assert.deepEqual(await session.port.submit("login", details), { state: "refused", code }); });
    assert.equal(paths.filter(path => path.endsWith("/sign-in")).length, closure ? 0 : 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    if (code === "PROFILE_SIGN_IN_REFUSED") {
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      assert.equal(paths.filter(path => path.endsWith("/state")).length, 4);
      assert.deepEqual(session.state, { state: "refused", code }, "an ordinary refusal survives signed-out and foreign draft reads");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      assert.deepEqual(session.state, active);
    } else {
      assert.deepEqual(session.state, { state: "signed-out", signUpRequired: false });
      assert.equal(session.port.unavailable, false);
    }
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); host.remove(); }
});

it("maps each Duo method state to its approved label, note and track without inventing completion", () => {
  assert.deepEqual(duoMethodLabels, { idle: "Not started", pending: "Pending", complete: "Completed", unknown: "Not confirmed", unavailable: "Unavailable" });
  {
    for (const state of ["idle", "pending", "complete", "unknown", "unavailable"] as const) {
      const { note, track } = duoMethodPresentation(state);
      const failed = state === "unknown" || state === "unavailable";
      assert.deepEqual(track.map(step => step.label), ["Started", failed ? "Not confirmed" : "Added in Duo", "Confirmed by Relay"]);
      assert.deepEqual(track.map(step => step.tone), state === "idle" ? ["off", "off", "off"] : state === "complete" ? ["complete", "complete", "complete"] : ["complete", failed ? "failed" : "pending", "off"]);
      assert.equal(note, state === "unknown" ? "Relay could not confirm this attempt. In Duo, open Manage devices and remove any device you do not recognize, then start over."
        : state === "unavailable" ? "Relay cannot set up this method from here. Return to Relay to check setup."
        : state === "complete" ? "This sign-in method is verified. No further enrollment is needed."
        : state === "pending" ? "Waiting for Duo security key enrollment."
        : "Fast Duo creates the software key only when Duo requests it.");
    }
  }
});
