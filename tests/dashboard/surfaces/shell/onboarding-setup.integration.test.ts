// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { ProfileOnboardingStateSchema } from "../../../../src/models/profiles/public-profile.js";
import type { ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { OnboardingSetup } from "../../../../src/dashboard/surfaces/shell/onboarding-setup.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
const draft = (browser: object) => ProfileOnboardingStateSchema.parse({ state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
  profileId: "00000000-0000-4000-8000-000000000003", step: "duo", methods: { key: idle }, browser });

async function mount(onboarding: ReturnType<typeof draft>, over: Partial<ServedOnboardingPort> = {}) {
  const never = () => Promise.reject(new Error("unused"));
  const port: ServedOnboardingPort = { reenrol: true, onboarding, complete: never, cancel: never,
    cancelDuo: never,
    showBrowser: never, reopenBrowser: never,
    openPortal: never, start: never, confirmDuo: never,
    ...over };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const read = (next: ReturnType<typeof draft>) => act(async () => root.render(createElement(OnboardingSetup, { page: "fast", port: { ...port, onboarding: next } })));
  await read(port.onboarding ?? onboarding);
  const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent === name);
  return { host, button, read, async close() { await act(async () => root.unmount()); host.remove(); } };
}

it.each([
  ["DUO_SETUP_OPEN_FAILED", /^Could not open setup window$/u],
  ["DUO_SETUP_STOP_FAILED", /^Could not reopen setup window while the old one is open$/u],
  ["DUO_SETUP_FILES_BUSY", /^Setup files are in use$/u],
] as const)("shows %s with its sentence and a Reopen action that dispatches the reopen command", async (code, sentence) => {
  const calls: string[] = [];
  const f = await mount(draft({ state: "failed", generation: 2, code }), { reopenBrowser: async () => { calls.push("reopen"); return draft({ state: "open", generation: 3 }); } });
  try {
    assert.match(f.host.querySelector("[role=alert]")?.textContent ?? "", sentence);
    assert.equal(f.button("Add this device")?.disabled, true);
    await act(async () => { f.button("Reopen")?.click(); });
    assert.deepEqual(calls, ["reopen"]);
  } finally { await f.close(); }
});

it("tells the operator the setup browser was closed and offers Reopen; a healthy window offers none", async () => {
  const closed = await mount(draft({ state: "closed", generation: 1 }));
  try {
    assert.match(closed.host.querySelector("[role=alert]")?.textContent ?? "", /setup browser was closed/u);
    assert.ok(closed.button("Reopen"));
  } finally { await closed.close(); }
  const open = await mount(draft({ state: "open", generation: 1 }));
  try { assert.equal(open.button("Reopen") === undefined, true); } finally { await open.close(); }
});

it("shows one plain failure and disables Add this device when the status read fails, with re-enrolment wording", async () => {
  const f = await mount(draft({ state: "open", generation: 1 }), { unavailable: true });
  try {
    const alerts = [...f.host.querySelectorAll("[role=alert]")].map(item => item.textContent);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0] ?? "", /^Could not read the setup status, retrying$/u);
    assert.equal(f.button("Add this device")?.disabled, true);
    assert.doesNotMatch(f.host.textContent ?? "", /Current profile authority is unavailable|sign-up|Onboarding 1|Fast Duo|capture|software key|enrol/iu);
    assert.equal(f.host.querySelector("h1")?.textContent, "Set up Duo again");
  } finally { await f.close(); }
});

it("shows a stop-refused failure once when Reopen is refused with the same failure", async () => {
  const code = "DUO_SETUP_STOP_FAILED";
  const f = await mount(draft({ state: "failed", generation: 2, code }), { reopenBrowser: async () => { throw Object.assign(new Error("refused"), { code }); } });
  try {
    await act(async () => { f.button("Reopen")?.click(); });
    assert.equal(f.host.querySelectorAll("[role=alert]").length, 1);
    assert.ok(f.button("Reopen"));
  } finally { await f.close(); }
});

it.each(["owned", "moved", "stale", "passive"])("settles Reopen with %s focus ownership", async ownership => {
  const opened = draft({ state: "open", generation: 2 });
  const late = Promise.withResolvers<typeof opened>();
  let requests = 0;
  const f = await mount(draft({ state: "closed", generation: 1 }), { firstSetup: true, reopenBrowser: () => {
    requests++;
    return late.promise;
  } });
  try {
    const reopen = f.button("Reopen"), cancel = f.button("Cancel setup");
    assert.ok(reopen && cancel);
    reopen.focus();
    if (ownership !== "passive") await act(async () => reopen.click());
    if (ownership === "moved") cancel.focus();
    await f.read(ownership === "stale" ? { ...opened, operationId: opened.profileId } : opened);
    await act(async () => late.resolve(opened));
    const portal = f.button("Open Duo");
    assert.ok(portal);
    assert.equal(portal.disabled, false);
    assert.equal(f.button("Reopen") === undefined, true);
    assert.equal(requests, ownership === "passive" ? 0 : 1);
    assert.equal(document.activeElement === portal, ownership === "owned");
    if (ownership === "moved") assert.equal(document.activeElement === cancel, true);
  } finally {
    late.resolve(opened);
    await f.close();
  }
});

it.each(["open", "refused"])("releases Reopen focus ownership on unmount before a late %s settlement", async outcome => {
  const opened = draft({ state: "open", generation: 2 });
  const late = Promise.withResolvers<typeof opened>();
  const f = await mount(draft({ state: "closed", generation: 1 }), { reopenBrowser: () => late.promise });
  const listeners = vi.spyOn(document, "addEventListener");
  let mounted = true;
  try {
    const reopen = f.button("Reopen");
    assert.ok(reopen);
    reopen.focus();
    await act(async () => reopen.click());
    assert.equal(f.button("Reopening…")?.disabled, true);
    const options = listeners.mock.calls.find(([event, , options]) => event === "focusin" && typeof options === "object" && options?.signal)?.[2];
    assert.ok(typeof options === "object" && options?.signal);
    assert.equal(options.signal.aborted, false);
    await f.close();
    mounted = false;
    assert.equal(options.signal.aborted, true);
    await act(async () => {
      if (outcome === "open") late.resolve(opened);
      else late.reject(Object.assign(new Error("refused"), { code: "DUO_SETUP_STOP_FAILED" }));
    });
    assert.equal(f.host.childElementCount, 0);
  } finally {
    listeners.mockRestore();
    if (mounted) await f.close();
    late.resolve(opened);
  }
});

it("holds a lost start until a fresh setup read and blocks cancellation during dispatch", async () => {
  const active = draft({ state: "open", generation: 1 });
  const pending = Promise.withResolvers<never>();
  let starts = 0;
  const f = await mount(active, { start: () => {
    starts++;
    return pending.promise;
  } });
  try {
    await act(async () => f.button("Add this device")?.click());
    assert.equal(f.button("Cancel setup")?.disabled, true);
    await act(async () => pending.reject(new Error("offline")));
    assert.equal(f.button("Add this device")?.disabled, true);
    assert.equal(f.host.querySelectorAll(".heading p").length, 1);
    await f.read({ ...active });
    assert.equal(f.button("Add this device")?.disabled, false);
    assert.equal(starts, 1);
  } finally { await f.close(); }
});
