import assert from "node:assert/strict";
import { it } from "vitest";
import { createSharedBrowserHost } from "../../../../src/backend/runtime/browser/shared-browser-host.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

type FakeTab = { isClosed(): boolean; close(): Promise<void>; authenticated: boolean };
function fakeTab(): FakeTab {
  let closed = false;
  return { isClosed: () => closed, async close() { closed = true; }, authenticated: false };
}

function browserSessionInterface(openTab: () => Promise<FakeTab> = async () => fakeTab()) {
  const clock = manualClock(new Date("2026-12-04T12:00:00.000Z"));
  const deadlines = new Map<number, () => void>();
  const processes: { crash(): void; closed: boolean }[] = [], launched: boolean[] = [];
  const host = createSharedBrowserHost({
    clock,
    scheduler: { schedule(deadline, callback) {
      deadlines.set(deadline, callback);
      return { cancel() { deadlines.delete(deadline); } };
    } },
    async launch(_mode, config) {
      launched.push(config.features.duoWebAuthn);
      let disconnect = () => {};
      const process = { closed: false, crash() { this.closed = true; disconnect(); } };
      processes.push(process);
      return {
        openTab,
        async close() { process.crash(); },
        onDisconnect(callback) { disconnect = callback; },
      };
    },
  });
  const signal = new AbortController().signal;
  return { host, processes, launched, deadlines, clock, request: { browserMode: "headless", signal, fingerprint: "test-identity",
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
    const second = host.acquire({ ...request, system: "ucpath", signal: wait.signal });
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
