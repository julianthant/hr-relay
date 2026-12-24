// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { SLOW_STARTUP_MS, STARTUP_READ_DEADLINE_MS } from "../../../../src/dashboard/app/startup/first-screen.js";
import { setupScreen } from "../../../../src/dashboard/app/workspace-signals-model.js";
import { start } from "./startup-harness.js";

const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
const draft = { browser: { state: "open", generation: 1 }, state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
  profileId: "00000000-0000-4000-8000-000000000002", step: "duo", methods: { key: idle } };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["never arrives", () => new Promise<never>(() => {}), /This could not load/u],
  ["fails to load", () => Promise.reject(new Error("Synthetic code failure")), /Synthetic code failure/u],
])("keeps one loader for a sign-in whose setup code %s, then announces the failure with Reload", async (_case, load, cause) => {
  vi.useFakeTimers();
  const reported: unknown[] = [];
  vi.stubGlobal("reportError", (error: unknown) => reported.push(error));
  const code = Promise.withResolvers<void>();
  vi.spyOn(setupScreen, "preload").mockImplementation(() => code.promise.then(load));
  const profile = Promise.withResolvers<void>();
  const app = await start({ "/api/v1/profile/state": async () => {
    await profile.promise;
    return Response.json(draft);
  } });
  try {
    const loader = app.host.querySelector("[data-startup-loading]");
    assert.ok(loader);
    await act(async () => vi.advanceTimersByTimeAsync(SLOW_STARTUP_MS));
    assert.match(loader.textContent ?? "", /Taking longer than usual/u);
    await act(async () => {
      profile.resolve();
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(vi.mocked(setupScreen.preload).mock.calls.length, 1);
    assert.ok(app.host.querySelector("[data-startup-loading]") === loader);
    assert.match(loader.textContent ?? "", /Taking longer than usual/u);
    await act(async () => {
      code.resolve();
      await vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS);
    });
    assert.equal(app.host.querySelector("[data-startup-loading]") === null, true);
    const alert = app.host.querySelector('[role="alert"]');
    assert.match(alert?.textContent ?? "", /Could not start Relay/u);
    assert.deepEqual([...alert?.querySelectorAll("button") ?? []].map(button => button.textContent), ["Reload"]);
    assert.equal(reported.length, 1);
    assert.match(String(reported[0]), cause);
  } finally { await app.stop(); }
});
