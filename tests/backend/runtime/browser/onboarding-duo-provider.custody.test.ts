import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, it } from "vitest";
import { ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import type { ProfileOnboardingDuoProvider } from "../../../../src/backend/profiles/onboarding-duo.js";
import { BIND, world } from "../../../support/helpers/browser/onboarding-duo-provider-fixture.js";

class TargetClosedError extends Error {}

function assertUncertainBrowserClosure(closure: Awaited<ReturnType<ProfileOnboardingDuoProvider["closeBrowser"]>>) {
  assert.equal(closure.state, "uncertain");
  if (closure.state !== "uncertain") throw new Error("uncertain browser closure required");
  assert.ok(closure.cause instanceof Error);
  assert.deepEqual(Object.keys(closure).toSorted(), ["cause", "state"]);
  return closure.cause;
}

describe("draft Duo provider", () => {
  for (const method of ["next", "browserNext"] as const) it(`retains browser lifetime and the original cause when ${method} terminates before context closure`, async () => {
    const w = world(), original = new Error("synthetic broker transport closed");
    let reported!: (error: Error) => void;
    const failure = new Promise<Error>(resolve => { reported = resolve; });
    try {
      await w.provider.start(w.attempt, w.bind, async error => { await w.reportFailure(error); reported(error); });
      w.rejectPoll(method, original);
      const retained = await failure;
      assert.ok(retained instanceof ProfileOnboardingDuoProviderError);
      assert.equal(retained.kind, "unknown"); assert.equal(retained.reason, "browser-lifetime");
      assert.equal(retained.cause, original); assert.equal(w.failures.length, 1);
      assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });
  for (const poll of ["idle", "next", "browserNext"] as const) for (const kind of ["operation", "worker-closed"] as const) it(`retains a genuine ${poll} ${kind} failure rejected before closing but caught after closing begins`, async () => {
    const w = world(), original = kind === "operation" ? new Error("synthetic genuine pre-close worker failure") : new TargetClosedError("synthetic worker closed before its context");
    try {
      if (poll === "idle") await w.provider.showBrowser(w.owner);
      else await w.provider.start(w.attempt, w.bind, w.reportFailure);
      if (kind === "worker-closed") w.closeWorker();
      w.rejectPoll(poll === "idle" ? "browserNext" : poll, original);
      w.beginContextClose();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (poll === "idle") {
        await w.closeBrowser();
        await assert.rejects(w.provider.showBrowser(w.owner), error => error instanceof ProfileOnboardingDuoProviderError
          && error.reason === "worker" && error.cause instanceof ProfileOnboardingDuoProviderError && error.cause.cause === original);
        assert.equal(w.launches(), 1);
      } else {
        assert.equal(w.failures.length, 1);
        const retained = w.failures[0]; assert.ok(retained instanceof ProfileOnboardingDuoProviderError);
        assert.equal(retained.reason, "browser-lifetime"); assert.equal(retained.cause, original);
      }
      assert.deepEqual(w.calls, []);
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });
  for (const poll of ["next", "browserNext"] as const) it(`retains ${poll} rejection and a prior callback failure when the close event overtakes its catch`, async () => {
    const w = world(), original = new Error("synthetic pre-close rejection"), callback = new Error("synthetic closure callback failure");
    try {
      await w.provider.start(w.attempt, w.bind, async error => { await w.reportFailure(error); throw callback; });
      w.rejectPoll(poll, original);
      await w.closeBrowser();
      await new Promise<void>(resolve => setImmediate(resolve));
      await assert.rejects(w.provider.cancel(w.attempt), error => {
        const pending: unknown[] = [error], seen = new Set<unknown>();
        while (pending.length) {
          const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
          if (value instanceof AggregateError) { const nested: readonly unknown[] = value.errors; pending.push(...nested); }
          if (value instanceof Error) pending.push(value.cause);
        }
        assert.ok(seen.has(original)); assert.ok(seen.has(callback)); return true;
      });
      assertUncertainBrowserClosure(await w.provider.closeBrowser(w.owner));
      await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1);
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });
  for (const poll of ["idle", "next", "browserNext"] as const) for (const proof of ["proved", "missing-event"] as const) {
    it(`settles ${poll} rejection during requested closure only after ${proof} physical closure`, async () => {
      const w = world();
      try {
        if (poll === "idle") await w.provider.showBrowser(w.owner);
        else await w.provider.start(w.attempt, w.bind, w.reportFailure);
        w.beginContextClose();
        w.rejectPoll(poll === "idle" ? "browserNext" : poll, new TargetClosedError("synthetic closing poll"));
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(w.failures.length, 0, "a pending close is not a separate worker failure");
        if (proof === "missing-event") w.withholdCloseEvent();
        await w.closeBrowser();
        const closure = await w.provider.closeBrowser(w.owner);
        if (proof === "proved") assert.deepEqual(closure, { state: "closed" }); else assertUncertainBrowserClosure(closure);
        if (poll !== "idle" && proof === "proved") {
          assert.equal(w.failures.length, 1);
          assert.ok(w.failures[0] instanceof ProfileOnboardingDuoProviderError);
          assert.equal(w.failures[0].kind, "unavailable");
        } else assert.deepEqual(w.failures, []);
        if (proof === "proved") { await w.provider.showBrowser(w.owner); assert.equal(w.launches(), 2); }
        else { await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1); }
        assert.deepEqual(w.calls, []);
      } finally { await w.closeBrowser(); await w.cleanup(); }
    });
  }
  for (const method of ["next", "browserNext"] as const) for (const proof of ["proved", "missing-event"] as const) {
    it(`retains a captured key after ${method} rejects before ${proof} physical closure`, async () => {
      const w = world();
      let acknowledge!: () => void;
      const retained = new Promise<void>(resolve => { acknowledge = resolve; });
      try {
        await w.provider.start(w.attempt, async input => ({ ...await w.bind(input),
          async retainUnknown() { w.calls.push("unknown"); acknowledge(); },
        }), w.reportFailure);
        await w.send("bind", BIND);
        await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
          transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
        await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId: randomUUID() });
        await new Promise<void>(resolve => setImmediate(resolve));
        w.rejectPoll(method, new Error("synthetic target closed before context event"));
        await retained;
        if (proof === "missing-event") w.withholdCloseEvent();
        await w.closeBrowser();
        const closure = await w.provider.closeBrowser(w.owner);
        if (proof === "proved") assert.deepEqual(closure, { state: "closed" }); else assertUncertainBrowserClosure(closure);
        assert.deepEqual(w.failures, []);
        assert.ok(w.calls.includes("unknown")); assert.ok(!w.calls.includes("portal-accepted"));
        if (proof === "proved") { await w.provider.showBrowser(w.owner); assert.equal(w.launches(), 2); }
        else { await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1); }
      } finally { await w.cleanup(); }
    });
  }

  for (const proof of ["proved", "missing-event"] as const) it(`lost active-stop ACK requires settled attempt and ${proof} physical closure`, async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.send("bind", BIND);
      await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
      await w.send("software-created", { credentialId: "cHVibGljLWlk", requestId: randomUUID() });
      w.loseActiveStopAck(); if (proof === "missing-event") w.withholdCloseEvent();
      const closure = await w.provider.closeBrowser(w.owner);
        if (proof === "proved") assert.deepEqual(closure, { state: "closed" }); else assertUncertainBrowserClosure(closure);
      assert.ok(w.calls.includes("unknown")); assert.ok(!w.calls.includes("portal-accepted"));
      if (proof === "proved") { await w.provider.showBrowser(w.owner); assert.equal(w.launches(), 2); }
      else { await assert.rejects(w.provider.showBrowser(w.owner), error => {
        assert.ok(error instanceof ProfileOnboardingDuoProviderError);
        assert.ok(error.cause instanceof AggregateError);
        const stop: unknown = error.cause.errors[0];
        assert.ok(stop instanceof ProfileOnboardingDuoProviderError); assert.ok(stop.cause instanceof Error);
        assert.equal(stop.cause.message, "synthetic active worker already closed");
        assert.ok(error.cause.errors[1] instanceof ProfileOnboardingDuoProviderError);
        return true;
      }); assert.equal(w.launches(), 1); }
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });
  it("hanging startup cannot prove active stop-only closure or permit replacement", async () => {
    const w = world();
    const entered = w.blockStartup();
    const starting = w.provider.start(w.attempt, w.bind, w.reportFailure);
    try {
      await entered; w.loseActiveStopAck();
      let settled = false;
      const closing = w.provider.closeBrowser(w.owner).then(result => { settled = true; return result; });
      await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(settled, false);
      assertUncertainBrowserClosure(await closing);
      await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1);
    } finally { w.releaseStartup(); await starting; await w.closeBrowser(); await w.cleanup(); }
  });
  it("hanging pump cannot become eligible when it settles after the unchanged deadline", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      w.blockPump(); w.loseActiveStopAck();
      let settled = false;
      const closing = w.provider.closeBrowser(w.owner).then(result => { settled = true; return result; });
      await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(settled, false);
      assertUncertainBrowserClosure(await closing);
      w.releasePump(); await new Promise<void>(resolve => setImmediate(resolve));
      await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1);
    } finally { w.releasePump(); await w.closeBrowser(); await w.cleanup(); }
  });
  it("reports the close stage and preserves the profile when a native probe settles after the deadline", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner);
      const entered = w.blockNativeProbe();
      const closing = w.provider.closeBrowser(w.owner);
      await entered;
      assertUncertainBrowserClosure(await closing);
      assert.ok(w.events.some(event => event.operation === "close-native-proof" && event.detail === "browser-lifetime"));
      assert.ok(existsSync(w.profile()));
      w.releaseNativeProbe();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(existsSync(w.profile()), "a late proof must not delete the profile after uncertain custody was retained");
      await assert.rejects(w.provider.showBrowser(w.owner));
      assert.equal(w.launches(), 1);
    } finally { w.releaseNativeProbe(); await w.closeBrowser(); await w.cleanup(); }
  });
  it("a late dispatch retention failure cannot be superseded by physical closure", async () => {
    const w = world();
    let release!: () => void, entered!: () => void, unknowns = 0;
    const held = new Promise<void>(resolve => { release = resolve; });
    const dispatching = new Promise<void>(resolve => { entered = resolve; });
    try {
      await w.provider.start(w.attempt, async input => ({ ...await w.bind(input),
        async recordCeremony() { entered(); await held; throw new Error("synthetic late dispatch failure"); },
        async retainUnknown() { if (++unknowns > 1) throw new Error("synthetic late retention failure"); },
      }), w.reportFailure);
      await w.send("bind", BIND);
      await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
      const ceremony = w.send("software-created", { credentialId: "cHVibGljLWlk", requestId: randomUUID() });
      await dispatching; w.loseActiveStopAck();
      let settled = false;
      const closing = w.provider.closeBrowser(w.owner).then(result => { settled = true; return result; });
      await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(settled, false); release();
      assert.deepEqual(await ceremony, { ok: false });
      assertUncertainBrowserClosure(await closing); assert.equal(unknowns, 2);
      await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1);
    } finally { release(); await w.closeBrowser(); await w.cleanup(); }
  });
  it("a changed attempt or browser owner cannot replace a closing retained attempt", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure); w.blockStop();
      const closing = w.provider.closeBrowser(w.owner);
      await assert.rejects(w.rawProvider.start({ ...w.attempt, attemptId: randomUUID() }, w.bind, w.reportFailure));
      await assert.rejects(w.provider.cancel({ ...w.attempt, attemptId: randomUUID() }));
      await assert.rejects(w.provider.showBrowser({ ...w.owner, generation: w.owner.generation + 1 }));
      w.releaseStop(); assert.deepEqual(await closing, { state: "closed" }); assert.equal(w.launches(), 1);
    } finally { w.releaseStop(); await w.closeBrowser(); await w.cleanup(); }
  });
  for (const proof of ["proved", "unproved"] as const) it(`lost worker-stop ACK requires ${proof} context closure before a new browser`, async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner); w.loseBrowserStopAck();
      if (proof === "unproved") w.withholdCloseEvent();
      const closure = await w.provider.closeBrowser(w.owner);
        if (proof === "proved") assert.deepEqual(closure, { state: "closed" }); else assertUncertainBrowserClosure(closure);
      if (proof === "proved") { await w.provider.showBrowser(w.owner); assert.equal(w.launches(), 2); }
      else { await assert.rejects(w.provider.showBrowser(w.owner)); assert.equal(w.launches(), 1); }
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });

  it("bounded failed arm closure stays uncertain and cannot permit a replacement attempt", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure); w.blockStop();
      await assert.rejects(w.provider.cancel(w.attempt), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "unknown");
      await assert.rejects(w.provider.start({ ...w.attempt, attemptId: randomUUID() }, w.bind, w.reportFailure));
      assertUncertainBrowserClosure(await w.provider.closeBrowser(w.owner));
      await assert.rejects(w.provider.showBrowser(w.owner), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "unknown");
      assert.equal(w.launches(), 1);
    } finally { w.releaseStop(); await w.closeBrowser(); await w.cleanup(); }
  });

  for (const proof of ["close-event", "missing-event"] as const) it(`closes Chromium under its deadline when the attempt close is uncertain, and keeps the attempt failure and profile: ${proof}`, async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure); w.blockStop();
      let attemptFailure: unknown;
      await assert.rejects(w.provider.cancel(w.attempt), error => { attemptFailure = error; return error instanceof ProfileOnboardingDuoProviderError && error.kind === "unknown"; });
      if (proof === "missing-event") w.withholdCloseEvent();
      const cause = assertUncertainBrowserClosure(await w.provider.closeBrowser(w.owner));
      assert.equal(w.contextClosed(), true, "the setup browser closes even though the attempt closure is unproved");
      if (proof === "close-event") assert.equal(cause, attemptFailure, "the attempt failure is the closure cause");
      else {
        assert.ok(cause instanceof AggregateError);
        assert.equal(cause.errors.length, 2);
        assert.equal(cause.errors[0], attemptFailure, "the attempt failure comes first");
        assert.ok(cause.errors[1] instanceof ProfileOnboardingDuoProviderError, "the unproved browser close follows");
      }
      assert.ok(existsSync(w.profile()), "unproved custody keeps the profile");
      await assert.rejects(w.provider.showBrowser(w.owner), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "unknown");
      assert.equal(w.launches(), 1);
    } finally { w.releaseStop(); await w.closeBrowser(); await w.cleanup(); }
  });

  it("retains broker and unknown-retention failures while fencing attempt and browser custody", async () => {
    const w = world();
    const original = new Error("synthetic broker failure"), retention = new Error("synthetic unknown-retention failure");
    try {
      await w.provider.start(w.attempt, async input => ({ ...await w.bind(input),
        async persistPending() { throw original; },
        async retainUnknown() { throw retention; },
      }), w.reportFailure);
      assert.deepEqual(await w.send("bind", BIND), { ok: true, value: { accountId: w.attempt.accountId } });
      assert.deepEqual(await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() }), { ok: false });
      await assert.rejects(w.provider.cancel(w.attempt), error => {
        assert.ok(error instanceof ProfileOnboardingDuoProviderError);
        assert.equal(error.kind, "unknown");
        let cause: unknown = error;
        while (cause instanceof Error && !(cause instanceof AggregateError)) cause = cause.cause;
        assert.ok(cause instanceof AggregateError);
        assert.equal(cause.errors.length, 2);
        assert.equal(cause.errors[0], original);
        assert.equal(cause.errors[1], retention);
        return true;
      });
      assert.deepEqual(w.failures, []);
      await assert.rejects(w.provider.start({ ...w.attempt, attemptId: randomUUID() }, w.bind, w.reportFailure),
        error => error instanceof ProfileOnboardingDuoProviderError && error.reason === "busy");
      assertUncertainBrowserClosure(await w.provider.closeBrowser(w.owner));
      await assert.rejects(w.provider.showBrowser(w.owner), error => error instanceof ProfileOnboardingDuoProviderError && error.kind === "unknown");
      assert.equal(w.launches(), 1);
      assert.ok(existsSync(w.profile()));
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });

  it("retains the named scope cause when a bound attempt holding a key becomes Unknown", async () => {
    const w = world();
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      await w.send("bind", BIND);
      await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
        transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
      assert.deepEqual(await w.send("software-created", { credentialId: "b3RoZXItaWQ", requestId: randomUUID() }), { ok: false });
      const failure = w.failures[0]; assert.ok(failure instanceof ProfileOnboardingDuoProviderError);
      assert.equal(failure.kind, "unknown"); assert.equal(failure.reason, "scope");
      assert.ok(w.calls.includes("unknown"));
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });
});
