// @vitest-environment jsdom
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, vi } from "vitest";
import { createServedOnboardingPort, duoSummary, signInProblems, validateOnboarding } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { useDuoBrowser } from "../../../../src/dashboard/surfaces/shell/onboarding-duo-model.js";
import { usePublicProfileSession } from "../../../../src/dashboard/surfaces/shell/onboarding-session-model.js";
import { PROFILE_PENDING_WAITS } from "../../../../src/models/profiles/public-profile.js";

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
