// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { z } from "zod";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DuoReenrolStateSchema, PROFILE_PENDING_WAITS, PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { useDuoReenrol } from "../../../../src/dashboard/surfaces/shell/onboarding-reenrol-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const operationId = "00000000-0000-4000-8000-000000000001", profileId = "00000000-0000-4000-8000-000000000003";
const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
const draft = DuoReenrolStateSchema.parse({ state: "duo-reenrol", operationId, profileId, step: "duo", methods: { key: idle }, browser: { state: "open", generation: 0 } });
const ready = DuoReenrolStateSchema.parse({ ...draft, step: "ready", methods: { key: { ...idle, state: "complete", operatorConfirmed: true, ceremonyObserved: true } } });
const active = PublicProfileStateSchema.parse({ state: "active", profileId, epoch: 2, duoState: "ready" });
const busy = { state: "refused", code: "PROFILE_DUO_REENROL_BUSY", busyCounts: { runs: 1, writes: 0, duo: 0, artifacts: 2, children: 0, commands: 0 } };

async function fixture(routes: Record<string, () => Response | Promise<Response>>, account?: Parameters<typeof useDuoReenrol>[2]) {
  const calls: { path: string; body: unknown }[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: init?.body === undefined ? undefined : JSON.parse(z.string().parse(init.body)) });
    const route = routes[path];
    if (!route) throw new Error(`unexpected ${path}`);
    return route();
  } });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let reenrol!: ReturnType<typeof useDuoReenrol>;
  function Probe() {
    reenrol = useDuoReenrol(client, true, account);
    return createElement("output", null, reenrol.port?.onboarding?.state ?? "closed");
  }
  await act(async () => root.render(createElement(Probe)));
  return { calls, reenrol: () => reenrol, async close() { await act(async () => root.unmount()); host.remove(); } };
}

it("holds replacement after a lost cancellation and refuses both commands", async () => {
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/cancel": () => Promise.reject(new Error("lost reply")),
  });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.cancel()); });
    const port = f.reenrol().port!;
    assert.equal(port.reenrolSwitch?.held, true);
    assert.equal(port.reenrolSwitch?.feedback, "Could not confirm the cancellation");
    await assert.rejects(port.complete());
    await assert.rejects(port.cancel());
    assert.equal(f.calls.filter(call => /cancel|commit/u.test(call.path)).length, 1);
  } finally { await f.close(); }
});

it("opens a served re-enrolment as the setup window's draft, never a mock", async () => {
  const f = await fixture({ "/api/v1/profile/duo/reenrol/begin": () => Response.json(draft), "/api/v1/profile/duo/reenrol/read": () => Response.json(draft) });
  try {
    assert.equal(f.reenrol().port, undefined);
    assert.equal(await act(() => f.reenrol().begin()), undefined);
    const port = f.reenrol().port;
    assert.equal(port?.reenrol, true);
    assert.equal(port?.onboarding?.operationId, operationId);
  } finally { await f.close(); }
});

it("shows the backend's text for a refused begin and opens nothing", async () => {
  const f = await fixture({ "/api/v1/profile/duo/reenrol/begin": () => Response.json({ state: "refused", code: "PROFILE_DUO_REENROL_OPEN" }, { status: 409 }) });
  try {
    const failure = await act(() => f.reenrol().begin());
    assert.equal(typeof failure, "string");
    assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); }
});

it("commits through the served route and closes the window", async () => {
  const f = await fixture({ "/api/v1/profile/duo/reenrol/begin": () => Response.json(draft), "/api/v1/profile/duo/reenrol/read": () => Response.json(draft), "/api/v1/profile/duo/reenrol/commit": () => Response.json(active) });
  try {
    await act(() => f.reenrol().begin());
    const result = await act(() => f.reenrol().port!.complete());
    assert.equal(result.state, "active");
    assert.ok(f.calls.some(call => call.path === "/api/v1/profile/duo/reenrol/commit" && JSON.stringify(call.body) === JSON.stringify({ operationId })));
    assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); }
});

it("keeps the window open and rethrows when the commit is refused", async () => {
  const f = await fixture({ "/api/v1/profile/duo/reenrol/begin": () => Response.json(draft), "/api/v1/profile/duo/reenrol/read": () => Response.json(draft), "/api/v1/profile/duo/reenrol/commit": () => Response.json({ state: "refused", code: "PROFILE_DUO_REENROL_OPEN" }, { status: 409 }) });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.complete()); });
    assert.equal(f.reenrol().port?.onboarding?.operationId, operationId);
  } finally { await f.close(); }
});

it("cancels through the served route and closes the window", async () => {
  const f = await fixture({ "/api/v1/profile/duo/reenrol/begin": () => Response.json(draft), "/api/v1/profile/duo/reenrol/read": () => Response.json(draft), "/api/v1/profile/duo/reenrol/cancel": () => Response.json(active) });
  try {
    await act(() => f.reenrol().begin());
    await act(() => f.reenrol().port!.cancel());
    assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); }
});

it.each(["settles", "settles after a transition wait", "cancels", "loses the commit reply"] as const)("retries only an explicitly requested busy switch until it %s", async outcome => {
  vi.useFakeTimers();
  let current = ready, commits = 0;
  let delayedRead: Promise<Response> | undefined;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => delayedRead ?? Response.json(current),
    "/api/v1/profile/duo/reenrol/commit": () => {
      if (++commits === 1) return Response.json(outcome === "settles after a transition wait" ? { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" } : busy, { status: 409 });
      if (outcome === "loses the commit reply") throw new Error("synthetic lost reply");
      return Response.json(active);
    },
    "/api/v1/profile/duo/reenrol/cancel": () => Response.json(active),
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  async function requestSwitch() {
    if (outcome === "settles after a transition wait") {
      await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: "PROFILE_TRANSITION_BLOCKED" }); });
      assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
      assert.equal(f.reenrol().port?.reenrolSwitch?.feedback, "Switches when current work is done");
    } else {
      await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: busy.code }); });
      assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Switches when current work is done$/u);
    }
  }
  try {
    await act(() => f.reenrol().begin());
    await tick();
    assert.equal(commits, 0);
    await requestSwitch();
    current = draft;
    await tick();
    assert.equal(commits, 1);
    current = ready;
    if (outcome === "cancels") {
      const read = Promise.withResolvers<Response>();
      delayedRead = read.promise;
      await tick();
      await act(() => f.reenrol().port!.cancel());
      await act(async () => { read.resolve(Response.json(ready)); });
    }
    await tick(); await tick();
    assert.equal(commits, outcome === "cancels" ? 1 : 2);
    if (outcome === "loses the commit reply") {
      assert.equal(f.reenrol().port?.onboarding?.operationId, operationId);
      assert.equal(f.reenrol().port?.reenrolSwitch?.held, true);
      assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Key change uncertain, restart Relay if locked out$/u);
    } else assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); vi.useRealTimers(); }
});

it("keeps a waiting switch available with its last counts through every later wait until it commits", async () => {
  vi.useFakeTimers();
  const waits = [...PROFILE_PENDING_WAITS["duo-switch"]].map((code, index) => [{ state: "refused", code },
    index === 0 ? Response.json(ready) : Response.json({ state: "refused", code }, { status: 409 })] as const);
  const commits: unknown[] = [busy, ...waits.map(([reply]) => reply)];
  let reads: Response[] = [];
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => reads.shift() ?? Response.json(ready),
    "/api/v1/profile/duo/reenrol/commit": () => { const reply = commits.shift(); return reply === undefined ? Response.json(active) : Response.json(reply, { status: 409 }); },
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: busy.code }); });
    for (const [reply, read] of waits) {
      reads = [read.clone()];
      await tick();
      assert.equal(f.reenrol().port?.unavailable, false, `${reply.code} read`);
      if (read.status === 409) await tick();
      assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true, reply.code);
      assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Switches when current work is done$/u, reply.code);
    }
    await tick();
    assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); vi.useRealTimers(); }
});

it.each([...PROFILE_PENDING_WAITS["duo-cancel"]])("keeps a cancelled setup pending with its last counts through %s, sends no further commit and settles", async code => {
  vi.useFakeTimers();
  let commits = 0;
  const cancels: unknown[] = [{ state: "refused", code, busyCounts: busy.busyCounts }, { state: "refused", code }];
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/commit": () => { commits++; return Response.json(busy, { status: 409 }); },
    "/api/v1/profile/duo/reenrol/cancel": () => { const reply = cancels.shift(); return reply === undefined ? Response.json(active) : Response.json(reply, { status: 409 }); },
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: busy.code }); });
    await act(async () => { await assert.rejects(f.reenrol().port!.cancel(), { code }); });
    for (const step of ["after the cancel click", "after a countless wait"]) {
      assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true, step);
      assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /Cancels setup when current work is done/u, step);
      await tick();
    }
    assert.equal(f.reenrol().port, undefined);
    assert.equal(commits, 1);
  } finally { await f.close(); vi.useRealTimers(); }
});

it("ends a waiting switch when a read says the draft is gone, and switches nothing afterwards", async () => {
  vi.useFakeTimers();
  let commits = 0, gone = true;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => gone ? Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 409 }) : Response.json(ready),
    "/api/v1/profile/duo/reenrol/commit": () => { commits++; return Response.json(busy, { status: 409 }); },
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: busy.code }); });
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
    assert.equal(f.reenrol().port?.reenrolSwitch?.feedback, "Switches when current work is done");
    await tick();
    assert.equal(f.reenrol().port?.unavailable, true);
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, false);
    assert.doesNotMatch(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /will switch|Switches after|Switches when/iu);
    gone = false;
    await tick(); await tick();
    assert.equal(commits, 1);
  } finally { await f.close(); vi.useRealTimers(); }
});

it.each([[1, "Switches after 1 run"], [3, "Switches after 3 runs"]] as const)("shows %i runs on the pending switch without sending a commit", async (runs, label) => {
  vi.useFakeTimers();
  let commits = 0;
  const newer = { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts: { ...busy.busyCounts, runs, artifacts: 0 } };
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(newer, { status: 409 }),
    "/api/v1/profile/duo/reenrol/commit": () => { commits++; return Response.json(busy, { status: 409 }); },
  });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.complete(), { code: busy.code }); });
    assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Switches when current work is done$/u);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
    assert.equal(f.reenrol().port?.reenrolSwitch?.feedback, label);
    assert.doesNotMatch(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /artifact|file/u);
    assert.equal(f.reenrol().port?.unavailable, false);
    assert.equal(commits, 1);
  } finally { await f.close(); vi.useRealTimers(); }
});

it("ends a cancellation that waited on a switch in another tab once the retry finds the draft gone, sending no commit", async () => {
  vi.useFakeTimers();
  const stale = { state: "refused", code: "PROFILE_SESSION_STALE" };
  let cancels = 0, gone = false;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => gone ? Response.json(stale, { status: 409 }) : Response.json(ready),
    "/api/v1/profile/duo/reenrol/cancel": () => { cancels++; if (cancels === 1) return Response.json(busy, { status: 409 }); gone = true; return Response.json(stale, { status: 409 }); },
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.cancel(), { code: busy.code }); });
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
    await tick();
    assert.equal(cancels, 2);
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, false);
    assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Duo setup not cancelled\. /u);
    await tick(); await tick();
    assert.equal(cancels, 2);
    assert.equal(f.calls.some(call => call.path.endsWith("/commit")), false);
  } finally { await f.close(); vi.useRealTimers(); }
});

it("shows the terminal refusal of a retried cancellation after its busy wait and stops asking", async () => {
  vi.useFakeTimers();
  const cancels: unknown[] = [busy, { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }];
  let asked = 0;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(ready),
    "/api/v1/profile/duo/reenrol/cancel": () => { asked++; return Response.json(cancels.shift() ?? active, { status: cancels.length === 0 && asked > 2 ? 200 : 409 }); },
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  function assertCancellationRefused() {
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, false);
    assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /^Duo setup not cancelled\. /u);
    assert.doesNotMatch(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /will cancel|Cancels setup|1 run/iu);
  }
  try {
    await act(() => f.reenrol().begin());
    await act(async () => { await assert.rejects(f.reenrol().port!.cancel(), { code: busy.code }); });
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
    assert.match(f.reenrol().port?.reenrolSwitch?.feedback ?? "", /Cancels setup when current work is done/u);
    await tick();
    assertCancellationRefused();
    await tick(); await tick();
    assert.equal(asked, 2);
    assert.equal(f.reenrol().port?.onboarding?.operationId, operationId);
  } finally { await f.close(); vi.useRealTimers(); }
});

it("reads status instead of beginning again after a lost setup reply", async () => {
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => { throw new Error("offline"); },
    "/api/v1/profile/state": () => { throw new Error("offline"); },
  });
  try {
    await act(() => f.reenrol().begin());
    await act(() => f.reenrol().begin());
    assert.equal(f.calls.filter(call => call.path.endsWith("/begin")).length, 1);
    assert.ok(f.calls.some(call => call.path.endsWith("/state")));
    assert.equal(f.reenrol().port, undefined);
  } finally { await f.close(); }
});

it.each(["first key", "open browser", "lost reopen reply", "idle replacement"] as const)("distinguishes off-screen reads for %s", async scenario => {
  vi.useFakeTimers();
  const unopened = { ...draft, browser: { state: "closed", generation: 0 } };
  const account = { state: "active", profileId, epoch: 2, duoState: scenario === "first key" ? "not-set-up" : "ready" } as const;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(scenario === "open browser" ? draft : unopened),
    "/api/v1/profile/duo/reenrol/reopen": () => Promise.reject(new Error("lost reply")),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(draft),
  }, account);
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await act(() => f.reenrol().begin());
    if (scenario === "lost reopen reply") {
      await act(async () => { await assert.rejects(f.reenrol().port!.reopenBrowser()); });
    }
    await tick();
    assert.equal(f.calls.filter(call => call.path.endsWith("/read")).length, scenario === "idle replacement" ? 0 : 1);
  } finally {
    await f.close();
    vi.useRealTimers();
  }
});

it.each(["commit", "cancel"] as const)("continues a pending %s off-screen from a passive draft", async action => {
  vi.useFakeTimers();
  const unopened = { ...draft, browser: { state: "closed", generation: 0 } };
  let requests = 0;
  const f = await fixture({
    "/api/v1/profile/duo/reenrol/begin": () => Response.json(unopened),
    "/api/v1/profile/duo/reenrol/read": () => Response.json(ready),
    [`/api/v1/profile/duo/reenrol/${action}`]: () => ++requests === 1
      ? Response.json(busy, { status: 409 }) : Response.json(active),
    "/api/v1/profile/state": () => Response.json(active),
  }, { state: "active", profileId, epoch: 2, duoState: "ready" });
  try {
    await act(() => f.reenrol().begin());
    const port = f.reenrol().port!;
    await act(async () => {
      await assert.rejects(action === "commit" ? port.complete() : port.cancel(), { code: busy.code });
    });
    assert.equal(f.reenrol().port?.reenrolSwitch?.waiting, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    assert.equal(requests, 2);
    assert.equal(f.calls.filter(call => call.path.endsWith("/read")).length, action === "commit" ? 1 : 0);
    assert.equal(f.reenrol().port, undefined);
  } finally {
    await f.close();
    vi.useRealTimers();
  }
});
