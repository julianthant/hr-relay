import assert from "node:assert/strict";
import { it } from "vitest";
import {
  assertSourceClosuresProved, createBrowserSourceRecovery, hasUnprovedSourceClosure, isRetainedSnapshot, retainAuthoritySourceClosure,
  retainUnprovedSourceOwners,
} from "../../../src/backend/storage/source-closure.js";

it("settles only the exact browser closure after its proof succeeds", async () => {
  const recovery = createBrowserSourceRecovery();
  const browser = retainAuthoritySourceClosure([new Error("synthetic close failure")], { directory: {} });
  const foreign = retainAuthoritySourceClosure([new Error("synthetic database failure")], { database: {} });
  recovery.retain(browser);
  assert.throws(() => assertSourceClosuresProved(new Set([browser])), error => error === browser);
  await recovery.prove(async () => {
    assertSourceClosuresProved(new Set([browser]));
    assert.throws(() => assertSourceClosuresProved(new Set([browser, foreign])), error => error === foreign);
  });
  assert.equal(hasUnprovedSourceClosure(browser), false);
  assert.throws(() => assertSourceClosuresProved(new Set([browser, foreign])), error => error === foreign);
});

it("retains a failed proof and does not inherit another browser's recovery scope", async () => {
  const recovery = createBrowserSourceRecovery();
  const failure = retainAuthoritySourceClosure([new Error("synthetic close failure")], { directory: {} });
  recovery.retain(failure);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const proof = recovery.prove(async () => { entered.resolve(); await release.promise; throw new Error("native proof failed"); });
  await entered.promise;
  assert.throws(() => assertSourceClosuresProved(new Set([failure])), error => error === failure);
  release.resolve();
  await assert.rejects(proof, /native proof failed/);
  assert.throws(() => assertSourceClosuresProved(new Set([failure])), error => error === failure);
});

it("never settles an independent source failure nested under the browser failure", async () => {
  const recovery = createBrowserSourceRecovery();
  const foreign = retainAuthoritySourceClosure([new Error("synthetic native probe failure")], { nativeResource: {} });
  const browser = retainAuthoritySourceClosure([foreign], { directory: {} });
  recovery.retain(browser);
  await assert.rejects(recovery.prove(async () => assertSourceClosuresProved(new Set([browser]))), error => error === browser);
  assert.equal(hasUnprovedSourceClosure(browser), true);
});

it("preserves refusal for ordinary errors passed to the source-custody assertion", () => {
  const failure = new Error("synthetic unexpected retained error");
  assert.throws(() => assertSourceClosuresProved(new Set([failure])), error => error === failure);
});

it.each(["work", "disposal"])("finds an unproved close thrown during %s when both operations fail", async phase => {
  const failure = retainAuthoritySourceClosure([new Error("close")], {});
  const work = new Error("work");
  const primary = phase === "work" ? failure : work;
  const secondary = phase === "work" ? work : failure;
  const failures = new Set<unknown>();
  assert.throws(() => {
    using resources = new DisposableStack();
    resources.defer(() => {
      throw secondary;
    });
    throw primary;
  }, (error: unknown) => {
    assert.ok(error instanceof Error && "error" in error && "suppressed" in error);
    assert.equal(error.error, secondary);
    assert.equal(error.suppressed, primary);
    assert.ok(hasUnprovedSourceClosure(error));
    failures.add(error);
    return true;
  });
  const recovery = createBrowserSourceRecovery();
  recovery.retain(failure);
  await recovery.prove(async () => undefined);
  assertSourceClosuresProved(failures);
});

it("retains a snapshot through nested cyclic disposal errors until both closes are proved", async () => {
  const first = retainAuthoritySourceClosure([new Error("first")], {});
  const second = retainAuthoritySourceClosure([new Error("second")], {});
  const stack = new DisposableStack();
  for (const failure of [first, second]) {
    stack.defer(() => {
      throw failure;
    });
  }
  const outer = Object.assign(new Error("disposal"), { error: new AggregateError([]), suppressed: new Error("work") });
  outer.error.errors.push(outer);
  assert.equal(hasUnprovedSourceClosure(outer), false);
  assert.throws(() => stack.dispose(), (error: unknown) => {
    outer.suppressed.cause = error;
    return true;
  });
  const snapshot = { path: "sample", assertUnchanged: () => undefined, dispose: () => undefined };
  assert.equal(isRetainedSnapshot(snapshot), false);
  retainUnprovedSourceOwners(outer, { snapshot });
  assert.equal(isRetainedSnapshot(snapshot), true);
  for (const failure of [first, second]) {
    assert.ok(hasUnprovedSourceClosure(outer));
    const recovery = createBrowserSourceRecovery();
    recovery.retain(failure);
    await recovery.prove(async () => undefined);
  }
  assert.equal(hasUnprovedSourceClosure(outer), false);
});
