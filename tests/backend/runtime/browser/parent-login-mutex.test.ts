import assert from "node:assert/strict";
import { it } from "vitest";
import { createParentLoginMutex } from "../../../../src/backend/runtime/browser/parent-login-mutex.js";

it("removes a cancelled login waiter and gives the next waiter the turn only after release", async () => {
  const acquireLogin = createParentLoginMutex(), signal = new AbortController().signal;
  const release = await acquireLogin(signal);
  const cancelled = new AbortController();
  const refused = assert.rejects(acquireLogin(cancelled.signal), { name: "AbortError" });
  let granted = false;
  const next = acquireLogin(signal).then(unlock => { granted = true; return unlock; });
  cancelled.abort();
  await refused;
  assert.equal(granted, false);
  release();
  (await next)();
});
