import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createSharedBrowserHost, withinDeadline, type BrowserTabLease } from "../../../../src/backend/runtime/browser/shared-browser-host.js";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

type FakeTab = { isClosed(): boolean; close(): Promise<void>; authenticated: boolean };
function fakeTab(): FakeTab {
  let closed = false;
  return { isClosed: () => closed, async close() { closed = true; }, authenticated: false };
}

function browserSessionInterface(openTab: () => Promise<FakeTab> = async () => fakeTab()) {
  const clock = manualClock(new Date("2026-12-04T12:00:00.000Z"));
  const deadlines = new Map<number, () => void>();
  const processes: { crash(): void; closed: boolean; duoCleared: number }[] = [], launched: boolean[] = [], faults: unknown[] = [];
  const control = { closeFailures: 0 };
  const host = createSharedBrowserHost({
    clock,
    onFault: error => { faults.push(error); },
    scheduler: { schedule(deadline, callback) {
      deadlines.set(deadline, callback);
      return { cancel() { deadlines.delete(deadline); } };
    } },
    async launch(_mode, config) {
      launched.push(config.features.duoWebAuthn);
      let disconnect = () => {};
      const process = { closed: false, duoCleared: 0, crash() { this.closed = true; disconnect(); } };
      processes.push(process);
      return {
        openTab,
        async clearDuoState() { process.duoCleared++; },
        async close() {
          if (control.closeFailures > 0) { control.closeFailures -= 1; throw new Error("synthetic browser close failure"); }
          process.crash();
        },
        onDisconnect(callback) { disconnect = callback; },
      };
    },
  });
  const signal = new AbortController().signal;
  return { host, processes, launched, deadlines, clock, control, faults, request: { browserMode: "headless", signal, fingerprint: "test-identity", signIn: "sign-in-one", acquireMs: 60_000, owner: "worker-one",
    config: { features: { duoWebAuthn: true }, paths: { duoExtensionDir: "extension" } } } as const };
}

it("serves different systems from one process and retains the authenticated tab after worker release", async () => {
  const { host, processes, request } = browserSessionInterface();
  try {
    const [ucpath, crm] = await Promise.all([
      host.acquire({ ...request, system: "ucpath" }),
      host.acquire({ ...request, system: "crm" }),
    ]);
    assert.equal(processes.length, 1);
    assert.notEqual(ucpath.tab, crm.tab);
    ucpath.tab.authenticated = true;
    await ucpath.release({ closeTab: false });
    assert.equal(processes[0]?.closed, false);
    const next = await host.acquire({ ...request, system: "ucpath" });
    assert.equal(next.tab, ucpath.tab);
    assert.equal(next.tab.authenticated, true);
    await Promise.all([next.release({ closeTab: false }), crm.release({ closeTab: false })]);
  } finally { await host.close(); }
});

it("admits one UCPath attachment at a time and relaunches after the process is lost", async () => {
  const { host, processes, request } = browserSessionInterface();
  try {
    const first = await host.acquire({ ...request, system: "ucpath" });
    const wait = new AbortController();
    await assert.rejects(host.acquire({ ...request, system: "ucpath" }), /own attachment/u, "a worker never waits on its own tab");
    const second = host.acquire({ ...request, owner: "worker-two", system: "ucpath", signal: wait.signal });
    wait.abort(new Error("waiting run cancelled"));
    await assert.rejects(second, /waiting run cancelled/u);
    assert.equal(processes.length, 1);
    assert.ok(processes[0]);
    processes[0].crash();
    assert.throws(first.assertCurrent);
    await first.release({ closeTab: true });
    const replacement = await host.acquire({ ...request, system: "ucpath" });
    assert.equal(processes.length, 2);
    assert.notEqual(replacement.tab, first.tab);
    await replacement.release({ closeTab: false });
  } finally { await host.close(); }
});

it("closes five minutes after the last attachment releases", async () => {
  const { host, processes, deadlines, clock, request } = browserSessionInterface();
  const lease = await host.acquire({ ...request, system: "onbase" });
  assert.equal(deadlines.size, 0);
  await lease.release({ closeTab: true });
  assert.equal(lease.tab.isClosed(), true);
  const expire = deadlines.get(clock.monotonicMs() + 300_000);
  assert.ok(expire);
  expire();
  await host.close();
  assert.equal(processes[0]?.closed, true);
});

it("cancels a stalled tab open, closes the tab that arrives late and still shuts down", async () => {
  let arrive: ((tab: FakeTab) => void) | undefined;
  const opening = Promise.withResolvers<void>();
  const { host, processes, request } = browserSessionInterface(() => {
    opening.resolve();
    return new Promise(resolve => { arrive = resolve; });
  });
  const cancel = new AbortController();
  const open = host.acquire({ ...request, system: "kuali", signal: cancel.signal });
  await opening.promise;
  cancel.abort(new Error("run stopped"));
  await assert.rejects(open, /run stopped/u);
  const late = fakeTab();
  arrive?.(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.isClosed(), true);
  await host.close();
  assert.equal(processes[0]?.closed, true);
});

it("relaunches with a new run's settings after a settings activation turns the Duo extension off", async () => {
  const { host, processes, launched, request } = browserSessionInterface();
  try {
    const before = await host.acquire({ ...request, system: "crm" });
    await before.release({ closeTab: false });
    const manual = { ...request.config, features: { duoWebAuthn: false } };
    const after = await host.acquire({ ...request, config: manual, system: "crm" });
    assert.deepEqual(launched, [true, false], "the next run launches without the extension for manual Duo");
    assert.equal(processes[0]?.closed, true);
    assert.notEqual(after.tab, before.tab);
    await after.release({ closeTab: false });
  } finally { await host.close(); }
});

it("serves concurrent runs of one system from separate tabs, while a second UCPath run waits and keeps reporting it", async () => {
  const { host, processes, deadlines, clock, request } = browserSessionInterface();
  try {
    const [first, second] = await Promise.all([host.acquire({ ...request, system: "kuali" }), host.acquire({ ...request, owner: "worker-two", system: "kuali" })]);
    assert.notEqual(first.tab, second.tab);
    assert.equal(processes.length, 1);
    const ucpath = await host.acquire({ ...request, system: "ucpath" });
    let heartbeats = 0;
    const waiting = host.acquire({ ...request, owner: "worker-two", system: "ucpath", waiting: () => { heartbeats++; } });
    await new Promise(resolve => setImmediate(resolve));
    for (let beat = 0; beat < 3; beat++) {
      deadlines.get(clock.monotonicMs() + 5_000)?.();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(heartbeats >= 3, "the queued run extends its acquisition deadline while it waits");
    await ucpath.release({ closeTab: false });
    const next = await waiting;
    assert.equal(next.tab, ucpath.tab);
    await Promise.all([next, first, second].map(lease => lease.release({ closeTab: false })));
  } finally { await host.close(); }
});

it("relaunches after a changed sign-in only once the other workers' tabs drain", async () => {
  const { host, processes, request } = browserSessionInterface();
  try {
    const held = await host.acquire({ ...request, system: "crm" });
    const old = await host.acquire({ ...request, owner: "worker-two", system: "ucpath" });
    await old.release({ closeTab: false });
    await assert.rejects(host.acquire({ ...request, fingerprint: "new-identity", system: "ucpath" }), /own attachment/u);
    let queued = false;
    const changed = host.acquire({ ...request, owner: "worker-two", fingerprint: "new-identity", system: "ucpath", waiting: () => { queued = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(queued, true, "the changed sign-in waits instead of reusing the old account's cookies");
    held.assertCurrent();
    assert.equal(processes[0]?.closed, false, "the other worker keeps its tab");
    await held.release({ closeTab: false });
    const fresh = await changed;
    assert.equal(processes[0]?.closed, true);
    assert.equal(processes.length, 2, "the new sign-in starts a new launch, which resets a profile whose stored sign-in changed");
    assert.notEqual(fresh.tab, old.tab);
    await fresh.release({ closeTab: false });
  } finally { await host.close(); }
});

it("holds the first tab of another system after a credential change until the old sign-in's tabs drain", async () => {
  const { host, processes, request } = browserSessionInterface();
  try {
    const held = await host.acquire({ ...request, system: "ucpath" });
    let queued = false;
    const kuali = host.acquire({ ...request, owner: "worker-two", signIn: "sign-in-two", system: "kuali", waiting: () => { queued = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(queued, true, "a system never opened in this profile still waits instead of inheriting the old account's SSO cookies");
    held.assertCurrent();
    assert.equal(processes.length, 1);
    await held.release({ closeTab: false });
    const fresh = await kuali;
    assert.equal(processes[0]?.closed, true);
    assert.equal(processes.length, 2, "the changed sign-in starts a new launch");
    await fresh.release({ closeTab: false });
  } finally { await host.close(); }
});

it("keeps other workers' tabs when one tab open fails, and relaunches once they drain", async () => {
  let opens = 0;
  const { host, processes, request } = browserSessionInterface(async () => {
    opens++;
    if (opens === 2) throw new Error("synthetic tab open failure");
    return fakeTab();
  });
  try {
    const held = await host.acquire({ ...request, system: "ucpath" });
    await assert.rejects(host.acquire({ ...request, owner: "worker-two", system: "crm" }), /synthetic tab open failure/u);
    held.assertCurrent();
    assert.equal(processes[0]?.closed, false, "the healthy worker keeps its live session");
    await held.release({ closeTab: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(processes[0]?.closed, true);
    const next = await host.acquire({ ...request, owner: "worker-two", system: "crm" });
    assert.equal(processes.length, 2);
    await next.release({ closeTab: false });
  } finally { await host.close(); }
});

it("clears only Duo's state for a fresh-profile recovery while another worker holds a tab", async () => {
  const { host, processes, request } = browserSessionInterface();
  let discarded = 0;
  try {
    const held = await host.acquire({ ...request, owner: "worker-two", system: "crm" });
    await host.discard(async () => { discarded++; });
    assert.deepEqual([discarded, processes[0]?.duoCleared], [0, 1]);
    held.assertCurrent();
    await held.release({ closeTab: false });
    await host.discard(async () => { discarded++; });
    assert.deepEqual([discarded, processes[0]?.closed], [1, true], "an unused profile is deleted whole");
  } finally { await host.close(); }
});

it("retries a failed tab release, keeps the attachment refused meanwhile and frees the slot once the close is proved", async () => {
  let failClose = true;
  const tab = fakeTab(), close = tab.close.bind(tab);
  tab.close = async () => { if (failClose) throw new Error("synthetic tab closure failure"); await close(); };
  const { host, request } = browserSessionInterface(async () => tab.isClosed() ? fakeTab() : tab);
  try {
    const lease = await host.acquire({ ...request, system: "onbase" });
    await assert.rejects(lease.release({ closeTab: true }), /synthetic tab closure failure/u);
    assert.throws(lease.assertCurrent, /no longer current/u);
    failClose = false;
    await lease.release({ closeTab: true });
    assert.equal(tab.isClosed(), true);
    const next = await host.acquire({ ...request, owner: "worker-two", system: "onbase" });
    assert.notEqual(next.tab, tab);
    await next.release({ closeTab: true });
  } finally { await host.close(); }
});

it("retries a failed browser stop after a crash and launches a fresh process once the stop is proved", async () => {
  const { host, processes, control, faults, request } = browserSessionInterface();
  try {
    const lease = await host.acquire({ ...request, system: "onbase" });
    control.closeFailures = 1;
    processes[0]?.crash();
    for (let turn = 0; turn < 10 && faults.length === 0; turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(faults.length, 1, "the failed stop is reported");
    assert.throws(lease.assertCurrent, /no longer current/u);
    await lease.release({ closeTab: true, browserLost: true });
    const next = await host.acquire({ ...request, owner: "worker-two", system: "onbase" });
    assert.equal(processes.length, 2);
    await next.release({ closeTab: true });
  } finally { await host.close(); }
});

it("keeps the last lease until a browser retired during setup is proved closed", async () => {
  let failSetup = true, lease: BrowserTabLease | undefined;
  const { host, processes, control, request } = browserSessionInterface(async () => {
    if (failSetup) throw new Error("synthetic tab setup refusal");
    return fakeTab();
  });
  await assert.rejects(host.acquire({ ...request, system: "onbase" }, value => { lease = value; }), /synthetic tab setup refusal/u);
  assert.ok(lease);
  control.closeFailures = 1;
  await assert.rejects(lease.release({ closeTab: true }), /synthetic browser close failure/u);
  assert.equal(processes[0]?.closed, false);
  await lease.release({ closeTab: true });
  assert.equal(processes[0]?.closed, true);
  failSetup = false;
  const next = await host.acquire({ ...request, owner: "worker-two", system: "onbase" });
  assert.equal(processes.length, 2);
  await next.release({ closeTab: true });
  await host.close();
});

it("ignores recovery from a released lease after another worker takes its tab", async () => {
  const { host, processes, request } = browserSessionInterface();
  try {
    const first = await host.acquire({ ...request, system: "ucpath" });
    await first.release({ closeTab: false });
    const next = await host.acquire({ ...request, system: "ucpath", owner: "worker-two" });
    assert.equal(next.tab, first.tab);
    await first.recover();
    next.assertCurrent();
    await next.release({ closeTab: false });
    assert.equal(processes[0]?.closed, false);
  } finally { await host.close(); }
});

it("reports the live sibling blocking recovery when the combined budget exceeds one timer", async () => {
  const { host, clock, request, processes } = browserSessionInterface();
  try {
    const lease = await host.acquire({ ...request, system: "onbase" });
    const sibling = await host.acquire({ ...request, system: "crm", owner: "worker-two" });
    const sessionAcquireMs = 2_147_480_000, closeProofMs = 15_000;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ready = Promise.withResolvers<void>();
    const recovery = withinDeadline({ clock, scheduler: createTimeoutDeadlineScheduler(clock) }, {
      work: ready.promise.then(() => lease.recover()),
      deadlineMs: sessionAcquireMs + 4 * closeProofMs,
      failure: () => new Error("Recovery timed out"),
    });
    clock.advanceMonotonic(1);
    vi.advanceTimersByTime(1);
    ready.resolve();
    await assert.rejects(recovery, error => error instanceof BrowserSessionClosureUnprovedError
      && /finish or stop the other workers/iu.test(error.message));
    assert.equal(vi.getTimerCount(), 0);
    sibling.assertCurrent();
    assert.equal(processes[0]?.closed, false);
    await sibling.release({ closeTab: true });
    await lease.recover();
  } finally {
    vi.useRealTimers();
    await host.close();
  }
});
