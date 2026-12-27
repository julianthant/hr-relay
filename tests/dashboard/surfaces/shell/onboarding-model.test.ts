// @vitest-environment jsdom
import { startupFailureSentence } from "../../../../src/dashboard/app/startup/startup-gate.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, vi } from "vitest";
import { createServedOnboardingPort, duoSummary, signInProblems } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { useDuoBrowser } from "../../../../src/dashboard/surfaces/shell/onboarding-duo-model.js";
import { usePublicProfileSession } from "../../../../src/dashboard/surfaces/shell/onboarding-session-model.js";
import { PROFILE_PENDING_WAITS } from "../../../../src/models/profiles/public-profile.js";
import { duoDraft } from "../../../support/fixtures/dashboard/sign-in-story-fixtures.js";
describe("Duo summary", () => {
  it("summarises each confirmed Duo method on its own", () => {
    assert.equal(duoSummary({ key: true }), "Security key ready");
    assert.equal(duoSummary({ key: false }), "Security key not added");
  });
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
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
  it.each([
    ["PROFILE_TRANSITION_BLOCKED", { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts: { ...counts, artifacts: 0 } }, /Wait for Relay to finish the current operation. Busy with 1 run/u],
    ["PROFILE_ALREADY_SET_UP", { state: "refused", code: "PROFILE_ALREADY_SET_UP" }, /Relay is already set up/u],
    ["PROFILE_DUO_REENROL_BUSY", { state: "refused", code: "PROFILE_DUO_REENROL_BUSY" }, /./u],
    ["PROFILE_LOGOUT_BLOCKED", { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, undefined],
    ["PROFILE_SESSION_STALE", { state: "refused", code: "PROFILE_SESSION_STALE" }, undefined],
  ] as const)("keeps the log out and its counts after %s until a terminal read", async (code, reply, signInLine) => {
    vi.useFakeTimers();
    const reads: unknown[] = [pendingLogout, reply, { state: "refused", code: "PROFILE_SESSION_STALE" }, { state: "cancelling", operationId }, { state: "signed-out", signUpRequired: false }];
    const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => Response.json(new URL(url).pathname.endsWith("/logout") ? reply : reads.length > 1 ? reads.shift() : reads[0]) });
    const host = document.createElement("div"), root = createRoot(host);
    let session!: ReturnType<typeof usePublicProfileSession>;
    function Probe() { session = usePublicProfileSession(client, true); return null; }
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    try {
      await act(async () => root.render(createElement(Probe)));
      await tick();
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
    if (paths.length === 1) return Response.json(blocked, { status: 409 });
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
    assert.deepEqual(paths, Array(3).fill("/api/v1/profile/state"));
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});
it("reconnects on an active read after a held transition", async () => {
  vi.useFakeTimers();
  const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000003", epoch: 2, duoState: "ready" };
  const paths: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    paths.push(new URL(url).pathname);
    return paths.length === 1 ? Response.json({ state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, { status: 409 }) : Response.json(active);
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe() { session = usePublicProfileSession(client, true); return null; }
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.deepEqual(session.state, { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" });
    await tick();
    assert.deepEqual(session.state, active);
    assert.deepEqual(paths, Array(2).fill("/api/v1/profile/state"));
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});
it.each(["the page is gone", "the session owner changes"] as const)("sends no log out for a held read that settles after %s", async superseded => {
  vi.useFakeTimers();
  const blocked = { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" }, paths: string[] = [];
  const deferred = Promise.withResolvers<Response>();
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; paths.push(path);
    return path.endsWith("/state") && ++reads === 2 ? deferred.promise : Response.json(blocked, { status: 409 });
  } });
  const host = document.createElement("div"), root = createRoot(host);
  let mounted = true;
  function Probe({ enabled = true }: { enabled?: boolean }) {
    usePublicProfileSession(client, enabled);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe, {})));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(reads, 2);
    if (superseded === "the page is gone") { await act(async () => root.unmount()); mounted = false; }
    else await act(async () => root.render(createElement(Probe, { enabled: false })));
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
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const closure = { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" } as const;
function startupProbe() {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div")), visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let session!: ReturnType<typeof usePublicProfileSession>;
  function Probe({ owner }: { owner: ReturnType<typeof createDashboardClient> }) {
    session = usePublicProfileSession(owner, true);
    return null;
  }
  function change(state: DocumentVisibilityState) {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  }
  async function dispose() {
    await act(async () => root.unmount());
    visibility.mockRestore();
    vi.useRealTimers();
  }
  return { root, visibility, Probe, change, dispose, get session() { return session; } };
}
it.each(["sign-in", "cancellation", "uncertain closure", "unmount", "replace", "terminal", "dispose", "idle failure"] as const)("defers a failed startup until visible and respects %s", async outcome => {
  const probe = startupProbe(), { root, Probe } = probe, change = (state: DocumentVisibilityState) => act(async () => probe.change(state));
  const pending = Promise.withResolvers<Response>(), recovery = Promise.withResolvers<Response>(), paths: string[] = [], draft = duoDraft("pending");
  let signal: AbortSignal | null | undefined;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    paths.push(new URL(url).pathname);
    if (paths.length === 1) throw new Error("startup unavailable");
    if (paths.length === 2) {
      signal = init?.signal;
      return pending.promise;
    }
    return paths.length === 3 && outcome === "uncertain closure" ? recovery.promise : Response.json({ state: "signed-out" });
  } });
  try {
    await act(async () => root.render(createElement(Probe, { owner: client })));
    assert.equal(probe.session.failure, true);
    assert.equal(probe.session.state, undefined);
    await advance(500);
    await change("hidden");
    await advance(3000);
    assert.equal(paths.length, 1);
    if (outcome === "unmount") {
      await act(async () => root.render(null));
      await change("visible");
      await advance(2000);
      assert.equal(paths.length, 1);
      return;
    }
    await change("visible");
    assert.equal(paths.length, 2);
    await change("hidden");
    if (outcome === "terminal" || outcome === "dispose" || outcome === "idle failure") {
      await advance(1800);
      await change("visible");
      await advance(100);
      assert.equal(paths.length, 2);
      if (outcome === "dispose") {
        await act(async () => root.render(null));
        assert.equal(signal?.aborted, true);
        await act(async () => { pending.resolve(Response.json(draft)); });
      } else if (outcome === "terminal") {
        await act(async () => { pending.resolve(Response.json({ state: "signed-out" })); });
        assert.deepEqual(probe.session.state, { state: "signed-out" });
      } else {
        await change("hidden");
        await act(async () => { pending.reject(new Error("still unavailable")); });
        await advance(3000);
        assert.equal(paths.length, 2);
      }
      await change("visible");
      await advance(2000);
      assert.equal(paths.length, outcome === "idle failure" ? 3 : 2);
      return;
    }
    await advance(2000);
    await change("visible");
    await change("visible");
    assert.equal(paths.length, 2);
    await change("hidden");
    if (outcome === "replace") {
      const owner = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ state: "signed-out" }) });
      await act(async () => root.render(createElement(Probe, { owner })));
      assert.equal(signal?.aborted, true);
      await act(async () => { pending.resolve(Response.json(draft)); });
      await change("visible");
      await advance(2000);
      assert.deepEqual(probe.session.state, { state: "signed-out" });
      assert.equal(paths.length, 2);
      return;
    }
    const protectedState = outcome === "sign-in" ? draft : outcome === "cancellation" ? { state: "cancelling", operationId: draft.operationId } : closure;
    await act(async () => { pending.resolve(Response.json(protectedState)); });
    assert.deepEqual(probe.session.state, protectedState);
    if (outcome === "uncertain closure") {
      assert.equal(startupFailureSentence(probe.session.state, probe.session.failure, probe.session.refusal), "The browser may not have closed. No file or credential changed.");
      assert.equal(paths.length, 3);
      await act(async () => recovery.resolve(Response.json({ state: "signed-out" })));
    }
    await advance(1000);
    assert.equal(paths.length, 3);
    assert.deepEqual(probe.session.state, { state: "signed-out" });
    await change("visible");
    await advance(2000);
    assert.deepEqual(paths, Array(3).fill("/api/v1/profile/state"));
  } finally { await probe.dispose(); }
});
it.each(["terminal active", "terminal signed-out", "terminal schema", "visible", "hidden during read", "parked before read", "parked after failure", "restored", "hidden again", "closure repeats", "hidden again and closure repeats"] as const)("keeps the due startup retry through uncertain closure when %s", async phase => {
  const probe = startupProbe(), { root, Probe, visibility, change } = probe;
  const pending = Promise.withResolvers<Response>(), recovery = Promise.withResolvers<Response>();
  const boundary = phase.startsWith("terminal"), parked = boundary || phase === "parked after failure", fast = parked || phase.endsWith("closure repeats");
  const restored = fast || phase === "restored" || phase === "hidden again";
  const terminal = fast ? { state: "active", profileId: duoDraft("pending").profileId, epoch: 2, duoState: "ready" } : { state: "signed-out" };
  let reads = 0, available = !fast;
  const makeClient = () => createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => {
    reads++;
    if (reads === 1 || reads === 4 && boundary && available) throw new Error("startup unavailable");
    if (reads === 2 && phase !== "parked before read") return pending.promise;
    if (reads === 3 && restored) return recovery.promise;
    return Response.json(available ? terminal : closure);
  } });
  async function reachWake() {
    if (phase === "hidden during read" || restored) visibility.mockReturnValue("hidden");
    if (parked) {
      await advance(100);
      await act(async () => { pending.reject(new Error("still unavailable")); });
    }
    await advance(parked ? 1000 : phase === "visible" ? 900 : 1100);
    assert.equal(reads, 2);
    if (restored) {
      await advance(700);
      change("visible");
      if (phase.startsWith("hidden again")) change("hidden");
      assert.equal(reads, parked ? 3 : 2);
      await advance(100);
      assert.equal(reads, parked ? 3 : 2);
    }
  }
  async function finishBoundary() {
    const schema = phase === "terminal schema", reply = phase === "terminal signed-out" ? { state: "signed-out" } : terminal;
    const expected = schema ? { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" } : reply;
    await advance(99);
    await act(async () => {
      recovery.resolve(Response.json(reply, { status: schema ? 409 : 200 }));
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(probe.session.state, undefined);
      await vi.advanceTimersByTimeAsync(1);
    });
    assert.equal(reads, 3);
    assert.deepEqual(probe.session.state, expected);
    await advance(2000);
    assert.equal(reads, 3);
    assert.deepEqual(probe.session.state, expected);
    available = true;
    await act(async () => root.render(createElement(Probe, { owner: makeClient() })));
    assert.equal(probe.session.failure, true);
    await advance(1000);
    assert.equal(reads, 5);
    assert.deepEqual(probe.session.state, terminal);
  }
  async function finishRecovery() {
    assert.deepEqual(probe.session.state, closure);
    assert.equal(reads, 3);
    if (!parked) await advance(fast ? 50 : 100);
    assert.equal(reads, 3);
    if (!parked) await act(async () => { recovery.resolve(Response.json(fast ? closure : terminal)); });
    if (fast) {
      await advance(parked ? 75 : 25);
      available = true;
      await advance(24);
      assert.deepEqual(probe.session.state, closure);
      assert.equal(reads, 3);
      await advance(1);
    }
  }
  try {
    await act(async () => root.render(createElement(Probe, { owner: makeClient() })));
    assert.equal(probe.session.failure, true);
    if (phase === "parked before read") {
      visibility.mockReturnValue("hidden");
      await advance(1100);
      assert.equal(reads, 1);
      await act(async () => probe.session.settleProfile(closure));
      assert.equal(reads, 2);
    } else {
      await advance(999);
      assert.equal(reads, 1);
      await advance(1);
      assert.equal(reads, 2);
      await reachWake();
      if (boundary) return await finishBoundary();
      await act(async () => { (parked ? recovery : pending).resolve(Response.json(closure)); });
      if (restored) await finishRecovery();
      if (phase === "visible") {
        assert.deepEqual(probe.session.state, closure);
        assert.equal(startupFailureSentence(probe.session.state, probe.session.failure, probe.session.refusal), "The browser may not have closed. No file or credential changed.");
        await advance(99);
        assert.equal(reads, 2);
        await advance(1);
      }
      assert.equal(reads, fast ? 4 : 3);
    }
    assert.deepEqual(probe.session.state, terminal);
    change("visible");
    await advance(2000);
    assert.equal(reads, phase === "parked before read" ? 2 : fast ? 4 : 3);
  } finally { await probe.dispose(); }
});
