// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { ProfileOnboardingStateSchema } from "../../../../src/models/profiles/public-profile.js";
import type { ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { OnboardingSetup } from "../../../../src/dashboard/surfaces/shell/onboarding-setup.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const done = { state: "complete", ceremonyObserved: true, portalAccepted: true, operatorConfirmed: true, exactCredentialRequestObserved: true };
const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
const draft = (methods: { key: object }, step: "duo" | "ready") => ProfileOnboardingStateSchema.parse({ state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
  profileId: "00000000-0000-4000-8000-000000000003", step, methods, browser: { state: "open", generation: 0 } });

async function mount(onboarding: ReturnType<typeof draft>, over: Partial<ServedOnboardingPort>) {
  const calls: string[] = [];
  const never = () => Promise.reject(new Error("unused"));
  const port: ServedOnboardingPort = { reenrol: true, onboarding, complete: never, cancel: never,
    cancelDuo: never,
    showBrowser: never, reopenBrowser: never,
    openPortal: never, start: never, confirmDuo: never,
    ...over };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(OnboardingSetup, { page: "fast", port })));
  const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent === name);
  return { calls, host, button, async close() { await act(async () => root.unmount()); host.remove(); } };
}

it("keeps Use new key off until the security key is proven and cancels from the same footer", async () => {
  const calls: string[] = [];
  const f = await mount(draft({ key: idle }, "duo"), { cancel: async () => { calls.push("cancel"); return { state: "active", profileId: "00000000-0000-4000-8000-000000000003", epoch: 1, duoState: "ready" }; } });
  try {
    assert.equal(f.button("Use new key")?.disabled, true);
    await act(async () => { f.button("Cancel setup")?.click(); });
    assert.deepEqual(calls, ["cancel"]);
  } finally { await f.close(); }
});

it("switches through the served port when the security key is proven and shows a refusal with the backend's text", async () => {
  const calls: string[] = [];
  const f = await mount(draft({ key: done }, "ready"), { complete: async () => { calls.push("complete"); throw Object.assign(new Error("refused"), { code: "PROFILE_DUO_REENROL_BUSY" }); } });
  try {
    assert.equal(f.button("Use new key")?.disabled, false);
    await act(async () => { f.button("Use new key")?.click(); });
    assert.deepEqual(calls, ["complete"]);
    assert.match(f.host.querySelector("[role=alert]")?.textContent ?? "", /^Cannot switch keys while Relay is busy$/u);
    assert.ok(f.button("Cancel setup"));
  } finally { await f.close(); }
});

it("shows what the automatic switch is waiting for and keeps cancellation available", async () => {
  const feedback = "Switches when current work is done";
  const f = await mount(draft({ key: done }, "ready"), { reenrolSwitch: { waiting: true, switching: false, feedback } });
  try {
    assert.equal(f.host.querySelector(".setup-footer [role=status]")?.textContent, feedback);
    assert.equal(f.button("Use new key")?.disabled, true);
    assert.equal(f.button("Cancel setup")?.disabled, false);
  } finally { await f.close(); }
});

it("offers only Reload while a key change is uncertain", async () => {
  const reenrolSwitch = { held: true, feedback: "Could not confirm the key change", waiting: false, switching: false };
  const f = await mount(draft({ key: done }, "ready"), { reenrolSwitch });
  try {
    assert.equal(f.button("Use new key")?.disabled, true);
    assert.equal(f.button("Cancel setup")?.disabled, true);
    assert.equal(f.host.querySelector<HTMLButtonElement>('[aria-label="Reload"]')?.disabled, false);
  } finally { await f.close(); }
});

it("sends one close command when both footer actions are pressed before React re-renders", async () => {
  const calls: string[] = [];
  const pending = (name: string) => () => { calls.push(name); return new Promise<never>(() => undefined); };
  const f = await mount(draft({ key: done }, "ready"), { complete: pending("complete"), cancel: pending("cancel") });
  try {
    const use = f.button("Use new key"), cancel = f.button("Cancel setup"); assert.ok(use); assert.ok(cancel);
    await act(async () => { use.click(); use.click(); cancel.click(); });
    assert.deepEqual(calls, ["complete"]);
    assert.equal(f.button("Switching…")?.getAttribute("aria-busy"), "true");
  } finally { await f.close(); }
});
