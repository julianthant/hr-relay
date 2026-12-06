import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createWorkerLoginScope, retireRetainedGate, WorkerLoginReleaseError } from "../../../../src/backend/runtime/workers/worker-login-scope.js";

function countingLock(failRelease = false) {
  const counts = { acquired: 0, released: 0 };
  const authentication = {
    authenticate: async () => "logged-in" as const,
    acquireLogin: async () => {
      counts.acquired += 1;
      return async () => {
        counts.released += 1;
        if (failRelease) throw new Error("release failed");
      };
    },
  };
  return { counts, authentication };
}

describe("worker login scope", () => {
  it("yields the held login lock and takes it again on the next acquire", async () => {
    const lock = countingLock(), login = createWorkerLoginScope(new AbortController().signal);
    await login.acquire(lock.authentication);
    await login.yield(new Error("refused"));
    assert.deepEqual(lock.counts, { acquired: 1, released: 1 });
    await login.yield(new Error("refused"));
    assert.deepEqual(lock.counts, { acquired: 1, released: 1 });
    await login.acquire(lock.authentication);
    assert.equal(await login.settle({ dispose: () => undefined }, { state: "returned", value: "signed-in" }), "signed-in");
    assert.deepEqual(lock.counts, { acquired: 2, released: 2 });
  });

  it("reports a failed yield with the error that caused it", async () => {
    const lock = countingLock(true), login = createWorkerLoginScope(new AbortController().signal), refusal = new Error("refused");
    await login.acquire(lock.authentication);
    await assert.rejects(login.yield(refusal), error => error instanceof WorkerLoginReleaseError && error.errors[0] === refusal);
  });

  it("releases the login lock and preserves a Duo disposal error when no gate remains", async () => {
    const lock = countingLock(), login = createWorkerLoginScope(new AbortController().signal);
    const failure = new Error("Duo release failed");
    await login.acquire(lock.authentication);
    await assert.rejects(login.settle(undefined, { state: "threw", error: failure }), error => error === failure);
    assert.deepEqual(lock.counts, { acquired: 1, released: 1 });
  });

  it.each([
    { custody: "retained", retained: true, disposals: 1, left: false },
    { custody: "already released", retained: false, disposals: 0, left: true },
  ])("retires a $custody gate only when it still holds the lease", ({ retained, disposals, left }) => {
    const disposed: unknown[] = [], failure = new Error("refused");
    const gate = { retainedForRecovery: () => retained, dispose: (error?: unknown) => { disposed.push(error); },
      withCeremony: async () => assert.fail("no ceremony") };
    assert.equal(retireRetainedGate(gate, failure), left ? gate : undefined);
    assert.deepEqual(disposed, Array.from({ length: disposals }, () => failure));
  });

  it("keeps a gate whose retirement release fails for a later retry", () => {
    const releaseFailure = new Error("release failed");
    const gate = { retainedForRecovery: () => true, dispose: () => { throw releaseFailure; },
      withCeremony: async () => assert.fail("no ceremony") };
    assert.throws(() => retireRetainedGate(gate, new Error("refused")), releaseFailure);
  });
});
