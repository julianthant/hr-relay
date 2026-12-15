import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { createParentLoginMutex } from "../../../../src/backend/runtime/browser/parent-login-mutex.js";
import { createSharedBrowserHost, type BrowserHostProfile } from "../../../../src/backend/runtime/browser/shared-browser-host.js";
import { createDuoCeremonyGateFactory, DUO_CEREMONY_LEASE_POLL_MS, DuoCeremonyReleaseFailedError } from "../../../../src/backend/runtime/gates/duo-ceremony-gate.js";
import { WorkerSessionManager, type WorkerBrowserSessionFactory } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import type { DuoCeremonyLeaseRepository } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { DuoTerminalRefusalError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { FingerprintSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import type { DuoCeremonyGate } from "../../../../src/workflow-kit/duo-ceremony-lease.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import {
  FIXTURE_DUO_CREDENTIAL_KEY,
  FIXTURE_DUO_LEASE_GRACE_MS,
  FIXTURE_DUO_LEASE_SESSION_ACQUIRE_MS,
  openDuoCeremonyLeaseDatabase,
} from "../../../support/helpers/duo-ceremony-fixtures.js";
import {
  EXECUTOR_WORKFLOW_ID,
  FIXTURE_SESSION_ACQUIRE_MS,
  ManualScheduler,
  healthyUcpathDriver,
  sessionFactoryHarness,
  sessionManagerFor,
} from "../../../support/helpers/phase1f-executor-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";

const UCPATH_NEED = { system: "ucpath", access: "read", session: "reuse-worker" } as const;
const RUN_FINGERPRINT = FingerprintSchema.parse("ab".repeat(32));
const CLOSE_FAILURE = new Error("fixture browser close failure");

function fakeTab() {
  let closed = false;
  return { isClosed: () => closed, close: async () => { closed = true; } };
}

async function sharedUcpathBrowser(clock: TestClock, leasesOver = (leases: DuoCeremonyLeaseRepository) => leases) {
  const scheduler = new ManualScheduler(clock);
  const database = await openDuoCeremonyLeaseDatabase(clock);
  for (const poolIndex of [1, 2, 3]) {
    testWorkerPorts(database, clock, { path: syntheticDatabasePath(database), descriptor: personLookupDescriptor, poolIndex });
  }
  const duoCeremony = createDuoCeremonyGateFactory({ leases: leasesOver(database.authority.duoCeremonyLeases),
    credentialKey: FIXTURE_DUO_CREDENTIAL_KEY, clock, scheduler, sessionAcquireMs: FIXTURE_DUO_LEASE_SESSION_ACQUIRE_MS,
    graceMs: FIXTURE_DUO_LEASE_GRACE_MS, pollIntervalMs: DUO_CEREMONY_LEASE_POLL_MS });
  const host = createSharedBrowserHost({ clock, scheduler, secondUcpathProfile: true,
    launch: async () => ({ openTab: async () => fakeTab(), clearDuoState: async () => undefined,
      close: async () => undefined, onDisconnect: () => undefined }) });
  const mutex = createParentLoginMutex(), base = sessionFactoryHarness({ ucpath: () => healthyUcpathDriver() });
  const served = new Map<string, BrowserHostProfile[]>(), pinned = new Map<string, BrowserHostProfile>();
  const factoryFor = (authenticate: (gate: DuoCeremonyGate) => Promise<"logged-in">, closeFailure?: Readonly<{ onClose: number; error: Error }>): WorkerBrowserSessionFactory => {
    let closes = 0;
    return {
      probeProfile: async () => undefined,
      discardProfile: async input => {
        const profile = served.get(input.workerId)?.at(-1);
        assert.ok(profile);
        pinned.set(input.workerId, profile);
        await host.discard(async () => undefined, profile);
        return { profileDirectory: `/fixture/${profile}` };
      },
      open: async input => {
        const profile = pinned.get(input.workerId);
        const lease = await host.acquire({ system: input.system, fingerprint: "sign-in", signIn: "sign-in",
          acquireMs: FIXTURE_SESSION_ACQUIRE_MS, owner: input.workerId, browserMode: "headless", signal: input.signal,
          config: { features: { duoWebAuthn: true }, paths: { duoExtensionDir: "/fixture/duo" } },
          ...(profile === undefined ? {} : { profile }), ...(input.extendAcquisition === undefined ? {} : { waiting: input.extendAcquisition }) });
        served.set(input.workerId, [...(served.get(input.workerId) ?? []), lease.profile]);
        const resource = await base.factory.open(input);
        return { ...resource,
          authentication: { authenticate: () => authenticate(input.duoCeremony),
            acquireLogin: async signal => { const release = await mutex(signal); return async () => { release(); }; } },
          close: async closeInput => {
            closes += 1;
            if (closes === closeFailure?.onClose) throw closeFailure.error;
            await lease.release({ closeTab: true });
            return await resource.close(closeInput);
          } };
      },
    };
  };
  return { factoryFor, served, scheduler, duoCeremony };
}

function manager(clock: TestClock, worker: number, factory: WorkerBrowserSessionFactory,
  browser: Awaited<ReturnType<typeof sharedUcpathBrowser>>) {
  const sessions = new WorkerSessionManager({
    workerId: WorkerIdSchema.parse(`person-lookup-worker-${worker}`), workflowId: EXECUTOR_WORKFLOW_ID,
    stores: taskStoreRegistry, factory, clock, scheduler: browser.scheduler, acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony: browser.duoCeremony,
  });
  sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
  return sessions;
}

function failingRelease(failOnCall: number) {
  const failure = new Error("sqlite: database is locked (fixture)");
  let calls = 0;
  const leasesOver = (leases: DuoCeremonyLeaseRepository): DuoCeremonyLeaseRepository => Object.freeze({
    acquire: (input: Parameters<DuoCeremonyLeaseRepository["acquire"]>[0]) => leases.acquire(input),
    get: (credentialKey: string) => leases.get(credentialKey),
    release: (input: Parameters<DuoCeremonyLeaseRepository["release"]>[0]) => {
      calls += 1;
      if (calls === failOnCall) throw failure;
      return leases.release(input);
    },
  });
  return { failure, leasesOver, calls: () => calls };
}

function causes(error: unknown): unknown[] {
  return error instanceof Error ? [error, ...causes(error.cause)] : [];
}

async function settledWithin<Value>(work: Promise<Value>, turns: number): Promise<boolean> {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; turn < turns && !settled; turn += 1) await new Promise(resolve => setImmediate(resolve));
  return settled;
}

describe("single-flight login", () => {

  it("authenticates once for two concurrent leases on one worker/system", async () => {
    const harness = sessionFactoryHarness({ ucpath: () => healthyUcpathDriver() });
    const manager = await sessionManagerFor(harness, manualClock(new Date("2026-08-03T09:00:00.000Z")));
    const need = { system: "ucpath", access: "read", session: "reuse-worker" } as const;
    const signal = new AbortController().signal;
    const order: string[] = [];
    await Promise.all([
      manager.withDriver(need, "prod", signal, { operation: async () => {
        order.push("first");
      } }),
      manager.withDriver(need, "prod", signal, { operation: async () => {
        order.push("second");
      } }),
    ]);
    assert.deepEqual(order, ["first", "second"], "leases must serialize, not interleave");
    assert.equal(harness.opens("ucpath"), 1, "one session open for both leases");
    assert.equal(harness.logins(), 1, "exactly one login for both leases");
  });

  it("lets a queued UCPath worker sign in while a Duo refusal recovery waits for its pinned profile", async () => {
    const clock = manualClock(new Date("2026-08-03T09:00:00.000Z")), start = clock.monotonicMs();
    const browser = await sharedUcpathBrowser(clock);
    const controller = new AbortController(), { signal } = controller;
    const queued = Promise.withResolvers<void>();
    const ceremonies: [string, number][] = [];
    let refusals = 0;
    const recovering = manager(clock, 1, browser.factoryFor(gate => gate.withCeremony<"logged-in">(async token => {
      ceremonies.push(["recovering", token.generation]);
      if (refusals++ > 0) return "logged-in";
      await queued.promise;
      throw new DuoTerminalRefusalError("ucpath", "fixture refusal", "https://duosecurity.com/");
    })), browser);
    const overflow = manager(clock, 2, browser.factoryFor(async () => "logged-in"), browser);
    const waiting = manager(clock, 3, browser.factoryFor(gate => gate.withCeremony<"logged-in">(async token => {
      ceremonies.push(["queued", token.generation]);
      return "logged-in";
    })), browser);
    const recovered = recovering.withDriver(UCPATH_NEED, "prod", signal, { operation: async () => "recovered" });
    await settledWithin(recovered, 5);
    const servedOverflow = overflow.withDriver(UCPATH_NEED, "prod", signal, { operation: async () => "served" });
    await settledWithin(servedOverflow, 5);
    const servedWaiting = waiting.withDriver(UCPATH_NEED, "prod", signal, { operation: async () => "served" });
    await settledWithin(servedWaiting, 5);
    const others = Promise.all([servedOverflow, servedWaiting]);
    try {
      assert.deepEqual(ceremonies, [["recovering", 1]]);
      assert.equal(browser.served.has("person-lookup-worker-3"), false);
      queued.resolve();
      assert.equal(await settledWithin(others, 200), true, "the queued worker signs in without waiting out its acquisition budget");
      assert.deepEqual(await others, ["served", "served"]);
      await waiting.closeAll("worker-stop");
      assert.equal(await settledWithin(recovered, 200), true, "the recovering worker reopens without waiting out its acquisition budget");
      assert.equal(await recovered, "recovered");
      assert.deepEqual(ceremonies, [["recovering", 1], ["queued", 2], ["recovering", 3]]);
      assert.deepEqual(browser.served.get("person-lookup-worker-1"), ["shared", "shared"]);
      assert.deepEqual(browser.served.get("person-lookup-worker-2"), ["ucpath-overflow"]);
      assert.deepEqual(browser.served.get("person-lookup-worker-3"), ["shared"]);
      assert.equal(clock.monotonicMs(), start);
    } finally {
      controller.abort();
      queued.resolve();
      await Promise.allSettled([recovered, others]);
      await Promise.all([recovering, overflow, waiting].map(sessions => sessions.closeAll("worker-stop")));
    }
  });

  it.each([
    { path: "the refusal handoff", failOnCall: 1, releases: 2, waiterGeneration: 2,
      unwound: (cause: unknown) => cause instanceof DuoTerminalRefusalError },
    { path: "the pinned retry's refusal", failOnCall: 2, releases: 3, waiterGeneration: 3,
      unwound: (cause: unknown) => cause instanceof Error && /AGAIN on a freshly created profile/.test(cause.message) },
    { path: "the pinned retry's refusal with a failed browser close", failOnCall: 2, releases: 3, waiterGeneration: 3,
      closeFailure: { onClose: 2, error: CLOSE_FAILURE },
      unwound: (cause: unknown) => cause instanceof AggregateError && cause.errors[0] instanceof DuoTerminalRefusalError
        && cause.errors[1] === CLOSE_FAILURE },
  ])("retries a one-time Duo lease release failure in $path so a waiting credential owner signs in", async ({ failOnCall, releases, waiterGeneration, unwound, closeFailure }) => {
    const clock = manualClock(new Date("2026-08-03T09:00:00.000Z"));
    const release = failingRelease(failOnCall);
    const browser = await sharedUcpathBrowser(clock, release.leasesOver);
    const controller = new AbortController(), { signal } = controller;
    const refusing = Promise.withResolvers<void>();
    const recovering = manager(clock, 1, browser.factoryFor(gate => gate.withCeremony<"logged-in">(async () => {
      await refusing.promise;
      throw new DuoTerminalRefusalError("ucpath", "fixture refusal", "https://duosecurity.com/");
    }), closeFailure), browser);
    const recovered = recovering.withDriver(UCPATH_NEED, "prod", signal, { operation: async () => "recovered" });
    await settledWithin(recovered, 5);
    const envelopeDeadline = clock.monotonicMs() + FIXTURE_SESSION_ACQUIRE_MS;
    const waiter = browser.duoCeremony.openGate({ workerId: WorkerIdSchema.parse("person-lookup-worker-3"), system: "ucpath", signal,
      envelopeDeadlineMonotonicMs: () => envelopeDeadline, cancelCeremony: () => undefined })
      .withCeremony(async token => token.generation);
    try {
      assert.equal(await settledWithin(waiter, 5), false, "the credential owner waits while the refusal holds the lease");
      refusing.resolve();
      await assert.rejects(recovered, (error: unknown) => {
        const released = causes(error).find(cause => cause instanceof DuoCeremonyReleaseFailedError);
        assert.ok(released instanceof DuoCeremonyReleaseFailedError, "the release failure stays observable");
        assert.equal(released.releaseError, release.failure);
        assert.ok(unwound(released.cause), "the refusal it unwound stays observable");
        return true;
      });
      assert.equal(release.calls(), releases, "settlement retried the failed release once");
      clock.advanceMonotonic(DUO_CEREMONY_LEASE_POLL_MS);
      for (const entry of browser.scheduler.pending()) if (entry.deadlineMonotonicMs <= clock.monotonicMs()) entry.fire();
      assert.equal(await settledWithin(waiter, 50), true, "the waiting owner acquires on its next poll");
      assert.equal(await waiter, waiterGeneration);
    } finally {
      controller.abort();
      refusing.resolve();
      await Promise.allSettled([recovered, waiter, recovering.closeAll("worker-stop")]);
    }
  });
});
