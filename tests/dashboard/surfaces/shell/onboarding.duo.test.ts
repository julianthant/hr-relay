// @vitest-environment jsdom
import { OnboardingSetup } from "../../../../src/dashboard/surfaces/shell/onboarding-setup.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { Onboarding } from "../../../../src/dashboard/surfaces/shell/onboarding.js";
import { type ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

async function verifyFinishFocus(step: "ready" | "duo") {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "complete" as const, ceremonyObserved: true, portalAccepted: true, operatorConfirmed: true, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "ready" as const, methods: { key: method } };
  let completed = 0, navigated = 0, uncertain = false;
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  const port: ServedOnboardingPort = { readRevision: 1, reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), onboarding,
    cancel: unused, cancelDuo: unused, start: unused, confirmDuo: unused,
    async complete() { completed++; if (uncertain) throw new Error("lost response"); return { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }; },
  };
  const props = { port, step, onDashboard() { navigated++; } };
  const finish = () => {
    const label = step === "ready" ? "Go to dashboard" : "Finish setup";
    const button = [...host.querySelectorAll("button")].find(control => control.textContent === label);
    assert.ok(button);
    return button;
  };
  try {
    await act(async () => root.render(createElement(Onboarding, props)));
    assert.equal(completed, 0); assert.equal(navigated, 0); assert.equal(finish().disabled, false);
    await act(async () => finish().click());
    assert.equal(completed, 1); assert.equal(navigated, 0); assert.ok(host.querySelector('[role="alert"]')?.textContent);
    uncertain = true;
    finish().focus();
    await act(async () => finish().click());
    assert.equal(completed, 2); assert.equal(navigated, 0); assert.equal(finish().disabled, true);
    assert.ok(document.activeElement === host.querySelector('[role="alert"] > [tabindex="-1"]'));
    await act(async () => finish().click()); assert.equal(completed, 2);
    const skip = host.querySelector<HTMLAnchorElement>("a.skip");
    assert.ok(skip);
    skip.focus();
    assert.ok(document.activeElement === skip);
    const refreshed = { ...port, onboarding: { ...onboarding }, complete: port.complete.bind(port) };
    await act(async () => root.render(createElement(Onboarding, { ...props, port: refreshed })));
    assert.ok(document.activeElement === skip);
    assert.equal(finish().disabled, true);
    await act(async () => finish().click());
    assert.equal(completed, 2);
    assert.equal(navigated, 0);
  } finally { await act(async () => root.unmount()); host.remove(); }
}

it("Ready only dispatches Finish and does not navigate on refusal or uncertain completion", () => verifyFinishFocus("ready"));

it("focuses recovery instructions after an uncertain Duo Finish without repeating it", () => verifyFinishFocus("duo"));

it("Finish navigates only after the matching active completion settles", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "complete" as const, ceremonyObserved: true, portalAccepted: true, operatorConfirmed: true, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "ready" as const, methods: { key: method } };
  const reply = Promise.withResolvers<import("../../../../src/models/profiles/public-profile.js").PublicProfileState>();
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  const port: ServedOnboardingPort = { reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), onboarding,
    cancel: unused, cancelDuo: unused, start: unused, confirmDuo: unused, complete: () => reply.promise };
  let navigated = 0;
  try {
    await act(async () => root.render(createElement(Onboarding, { port, step: "ready", onDashboard() { navigated++; } })));
    await act(async () => host.querySelector<HTMLButtonElement>("main button:not(ol button)")!.click());
    assert.equal(navigated, 0);
    await act(async () => { reply.resolve({ state: "active", profileId: onboarding.profileId, epoch: 1, duoState: "ready" }); });
    assert.equal(navigated, 1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["success", "rejection"])("a late Finish %s leaves the replacement draft ready and focused", async outcome => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "complete" as const, ceremonyObserved: true, portalAccepted: true, operatorConfirmed: true, exactCredentialRequestObserved: false };
  const draft = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "ready" as const, methods: { key: method } };
  const reply = Promise.withResolvers<import("../../../../src/models/profiles/public-profile.js").PublicProfileState>();
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  const port: ServedOnboardingPort = { reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), onboarding: draft,
    cancel: unused, cancelDuo: unused, start: unused, confirmDuo: unused, complete: () => reply.promise };
  let navigated = 0;
  const props = { step: "ready" as const, onDashboard() { navigated++; } };
  const finish = () => host.querySelector<HTMLButtonElement>("main button:not(ol button)");
  try {
    await act(async () => root.render(createElement(Onboarding, { ...props, port })));
    const button = finish();
    assert.ok(button);
    await act(async () => button.click());
    assert.equal(finish()?.disabled, true);
    await act(async () => root.render(createElement(Onboarding, { ...props, port: { ...port, onboarding: { ...draft, operationId: "00000000-0000-4000-8000-000000000003" } } })));
    assert.equal(finish()?.disabled, false);
    const skip = host.querySelector<HTMLAnchorElement>("a.skip");
    assert.ok(skip);
    skip.focus();
    assert.ok(document.activeElement === skip);
    await act(async () => {
      if (outcome === "success") reply.resolve({ state: "active", profileId: draft.profileId, epoch: 1, duoState: "ready" });
      else reply.reject(new Error("lost response"));
    });
    assert.equal(navigated, 0);
    assert.ok(document.activeElement === skip);
    assert.ok(host.querySelector('[role="alert"]') === null);
    assert.equal(finish()?.disabled, false);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("leaving a draft requires confirmed cancellation", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const, methods: { key: method } };
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  let allow = false, cancelled = 0;
  const port: ServedOnboardingPort = { reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), onboarding,
    complete: unused, cancelDuo: unused, start: unused, confirmDuo: unused,
    async cancel() { cancelled++; return allow ? { state: "signed-out" } : { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }; } };
  let cancellations = 0;
  const props = { port, step: "duo" as const, onDashboard() { cancellations++; } };
  const details = () => { const button = [...host.querySelectorAll<HTMLButtonElement>("footer button")].find(button => button.textContent === "Cancel setup");
    assert.ok(button); return button; };
  try {
    await act(async () => root.render(createElement(Onboarding, props)));
    await act(async () => details().click());
    assert.equal(cancelled, 0);
    const confirm = () => { const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Cancel setup");
      assert.ok(button); return button; };
    await act(async () => confirm().click());
    assert.equal(cancelled, 1);
    assert.equal(cancellations, 0);
    allow = true;
    await act(async () => details().click());
    await act(async () => confirm().click());
    assert.equal(cancelled, 2);
    assert.equal(cancellations, 1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("the served consent dialog closes when its displayed attempt is replaced", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const attemptId = "00000000-0000-4000-8000-000000000003";
  const idle = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const draft = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const, methods: { key: { ...idle, state: "pending" as const, attemptId } } };
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  let confirmed = 0;
  const port: ServedOnboardingPort = { reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }),
    openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), onboarding: draft,
    complete: unused, cancel: unused, cancelDuo: unused, start: unused,
    async confirmDuo() { confirmed++; return draft; } };
  try {
    await act(async () => root.render(createElement(OnboardingSetup, { page: "duo", port })));
    const add = [...host.querySelectorAll("button")].find(button => button.textContent === "Add this device"); assert.ok(add);
    await act(async () => add.click());
    assert.ok(document.querySelector('[role="dialog"]'));
    const cancel = [...document.querySelectorAll("button")].find(button => button.textContent === "Cancel");
    assert.ok(cancel);
    await act(async () => cancel.click());
    await vi.waitFor(() => assert.ok(document.activeElement === add));
    await act(async () => add.click());
    const confirm = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Device added");
    assert.equal(confirm()?.disabled, true);
    await act(async () => confirm()?.click());
    assert.equal(confirmed, 0);
    const observed = { ...draft, methods: { key: { ...draft.methods.key, ceremonyObserved: true } } };
    await act(async () => root.render(createElement(OnboardingSetup, { page: "duo", port: { ...port, onboarding: observed } })));
    assert.equal(confirm()?.disabled, false);
    await act(async () => root.render(createElement(OnboardingSetup, { page: "duo", port: { ...port, onboarding: { ...draft,
      methods: { ...draft.methods, key: { ...draft.methods.key, attemptId: "00000000-0000-4000-8000-000000000004" } } } } })));
    assert.equal(document.querySelector('[role="dialog"]') === null, true); assert.equal(confirmed, 0);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("unknown enrollment copy directs checking Duo before starting that method over", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const method = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const,
    methods: { key: { ...method, state: "unknown" as const, attemptId: "00000000-0000-4000-8000-000000000003" } } };
  const unavailable = async () => ({ state: "refused" as const, code: "PROFILE_AUTHORITY_UNAVAILABLE" as const });
  const port: ServedOnboardingPort = { reopenBrowser: unavailable, onboarding, unavailable: true,
    showBrowser: unavailable, openPortal: unavailable, complete: unavailable, cancel: unavailable, cancelDuo: unavailable, start: unavailable, confirmDuo: unavailable };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port })));
    assert.equal(host.querySelector("h1")?.textContent, "Set up Duo");
    assert.match(host.textContent ?? "", /Security keyNot confirmed/);
    assert.doesNotMatch(host.textContent ?? "", /outcome unknown|Needs review|may already have been added/);
    assert.equal(host.querySelector(".heading p")?.textContent, "Could not read the setup status, retrying");
    await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port: { ...port, unavailable: false } })));
    assert.equal(host.querySelector(".heading p")?.textContent, "Remove unfamiliar devices, then restart setup in Relay");
    assert.doesNotMatch(host.textContent ?? "", /Security key is next|Start with a security key|then add a security key|Security key not added/);
    for (const state of ["pending", "unavailable"] as const) {
      const currentPort = { ...port, unavailable: false, onboarding: { ...onboarding, methods: { ...onboarding.methods, key: { ...onboarding.methods.key, state } } } };
      await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port: currentPort })));
      assert.equal(host.querySelector("h1")?.textContent, "Set up Duo");
      assert.match(host.textContent ?? "", state === "pending" ? /Security keyPending/ : /Security keyUnavailable/);
      assert.doesNotMatch(host.textContent ?? "", /Start with a security key|Next, add a security key/);
      if (state === "unavailable") assert.ok(!host.querySelector(".form-error"));
    }
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("both served setup pages keep method outcomes visible without offering another failed capture", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const method = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const calls: string[] = [];
  const unavailable = async () => ({ state: "refused" as const, code: "PROFILE_AUTHORITY_UNAVAILABLE" as const });
  async function checkPage(page: "fast" | "duo") {
    for (const [state, label] of [["idle", "Not started"], ["pending", "Waiting for Duo"], ["complete", "Added"], ["unknown", "Not confirmed"], ["unavailable", "Unavailable"]] as const) {
      const port: ServedOnboardingPort = { reopenBrowser: unavailable,
        onboarding: { browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "duo",
          methods: { key: { ...method, state, attemptId: "00000000-0000-4000-8000-000000000003" } } },
        showBrowser: unavailable, openPortal: unavailable, complete: unavailable, cancel: unavailable, cancelDuo: unavailable,
        start: async () => { calls.push("start"); return unavailable(); }, confirmDuo: unavailable };
      await act(async () => root.render(createElement(OnboardingSetup, { page, port })));
      const row = host.querySelector(".method-list li"); assert.ok(row);
      assert.equal(row.querySelector(".method-status")?.textContent, label);
      const steps = { idle: "In Duo, open Other options, then Manage devices", pending: "Add the matching device in Duo",
        complete: "Go back to Relay to finish", unknown: "Remove unfamiliar devices, then restart setup in Relay", unavailable: "Return to Relay to check setup" };
      assert.equal(host.querySelector(".heading p")?.textContent, steps[state]);
      assert.doesNotMatch(host.textContent ?? "", /Not added|Needs review|outcome unknown/);
      assert.match(host.querySelector(".sr-only")?.textContent ?? "", /Security key: /);
      if (state === "unknown" || state === "unavailable") {
        await act(async () => host.querySelector<HTMLButtonElement>(".method-head")!.click());
        const capture = [...host.querySelectorAll("button")].find(button => button.textContent === "Add this device");
        assert.ok(capture); assert.equal(capture.disabled, true);
        await act(async () => capture.click());
        assert.equal(calls.length, 0);
        assert.equal(host.textContent?.includes("Remove unfamiliar devices, then restart setup in Relay"), state === "unknown");
      }
    }
  }
  try {
    await checkPage("fast");
    await checkPage("duo");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("selects the security key card and blocks selection while it is pending or busy", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const idle = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const draft = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const, methods: { key: idle } };
  const unused = async (): Promise<never> => { throw new Error("unexpected command"); };
  let settle!: (value: typeof draft) => void;
  const port: ServedOnboardingPort = { reopenBrowser: unused, onboarding: draft,
    complete: unused, cancel: unused,
    cancelDuo: unused, start: unused, confirmDuo: unused,
    showBrowser: unused,
    openPortal: () => new Promise(resolve => { settle = resolve; }) };
  const cards = () => [...host.querySelectorAll<HTMLButtonElement>(".method-head")];
  try {
    await act(async () => root.render(createElement(OnboardingSetup, { page: "fast", port })));
    assert.equal(cards().length, 1);
    assert.equal(cards()[0].getAttribute("aria-pressed"), "true");
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Open Duo")!.click());
    assert.ok(cards().every(card => card.disabled));
    await act(async () => settle(draft));
    assert.ok(cards().every(card => !card.disabled));
    await act(async () => root.render(createElement(OnboardingSetup, { page: "fast", port: { ...port, onboarding: { ...draft, methods: { key: { ...idle, state: "pending", attemptId: "00000000-0000-4000-8000-000000000003" } } } } })));
    assert.ok(cards().every(card => card.disabled));
    assert.equal(cards()[0].querySelector(".method-status")?.textContent, "Waiting for Duo");
    assert.ok([...host.querySelectorAll("button")].find(button => button.textContent === "Stop"));
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("opening the setup browser spins the button and keeps the same next step", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const idle = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const draft = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const, methods: { key: idle } };
  const unused = async (): Promise<never> => { throw new Error("unexpected command"); };
  let settle!: (value: typeof draft) => void;
  const port: ServedOnboardingPort = { reopenBrowser: () => new Promise(resolve => { settle = resolve; }), onboarding: draft,
    complete: unused, cancel: unused,
    cancelDuo: unused, start: unused, confirmDuo: unused,
    openPortal: unused,
    showBrowser: () => new Promise(resolve => { settle = resolve; }) };
  const instruction = () => host.querySelector("header p")?.textContent;
  const show = () => host.querySelector<HTMLButtonElement>(".actions button:last-child");
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port })));
    const before = instruction();
    assert.equal(before, "In Duo, open Other options, then Manage devices");
    assert.equal(host.querySelectorAll(".heading p").length, 1);
    assert.equal(show()?.getAttribute("aria-busy"), null);
    await act(async () => show()!.click());
    assert.equal(instruction(), "Opening setup window…");
    assert.equal(show()?.getAttribute("aria-busy"), "true");
    assert.equal(show()?.disabled, true);
    assert.ok(show()?.querySelector("svg"));
    await act(async () => settle(draft));
    assert.equal(instruction(), before);
    assert.equal(show()?.getAttribute("aria-busy"), null);
    assert.equal(show()?.disabled, false);
    assert.equal(show()?.querySelector("svg") === null, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

const idleMethod = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
const duoDraft = (key: typeof idleMethod | (Omit<typeof idleMethod, "state"> & { state: "pending" | "complete"; attemptId?: string }), browser: { state: "open" | "opening" | "reopening"; generation: number } = { state: "open", generation: 1 }) => ({
  browser, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002",
  step: key.state === "complete" ? "ready" as const : "duo" as const, methods: { key } });
const unusedCommand = async (): Promise<never> => { throw new Error("unexpected command"); };
const duoPort = (onboarding: ReturnType<typeof duoDraft>, overrides: Partial<ServedOnboardingPort> = {}): ServedOnboardingPort => ({ onboarding, complete: unusedCommand, cancel: unusedCommand,
  cancelDuo: unusedCommand, start: unusedCommand, confirmDuo: unusedCommand, openPortal: unusedCommand, showBrowser: unusedCommand, reopenBrowser: unusedCommand, ...overrides });

it("points to Show window after it fails instead of offering portal instructions", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const port = duoPort(duoDraft(idleMethod));
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "duo", port, onDashboard() {} })));
    await act(async () => host.querySelector<HTMLButtonElement>(".actions button:last-child")?.click());
    assert.ok(host.querySelector(".heading p")?.textContent === "Select Show window to try again");
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "Select Show window to try again");
    assert.doesNotMatch(host.textContent ?? "", /Other options/u);
  } finally { await act(async () => root.unmount()); }
});

it("a Duo attempt says what it waits for and adds Still waiting after ten seconds, per attempt, without inventing a timeout", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const pending = (attemptId: string) => ({ ...idleMethod, state: "pending" as const, attemptId });
  const render = (attemptId: string) => act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port: duoPort(duoDraft(pending(attemptId))) })));
  const line = () => host.querySelector(".heading p")?.textContent;
  try {
    await render("00000000-0000-4000-8000-000000000003");
    assert.equal(line(), "Waiting for Duo to add Security key");
    assert.equal(host.querySelector<HTMLButtonElement>(".actions button")?.disabled, false, "Cancel setup stays available");
    await act(async () => { vi.advanceTimersByTime(10_000); });
    assert.equal(line(), "Still waiting for Duo to add Security key");
    await act(async () => { vi.advanceTimersByTime(3_600_000); });
    assert.equal(line(), "Still waiting for Duo to add Security key", "only the setup owner ends an attempt");
    assert.equal(host.querySelector(".actions button:last-child")?.textContent, "Show window");
    await render("00000000-0000-4000-8000-000000000004");
    assert.equal(line(), "Waiting for Duo to add Security key", "a new attempt starts its own wait");
  } finally { vi.useRealTimers(); await act(async () => root.unmount()); host.remove(); }
});

it("opening the setup window says so and adds Still opening after ten seconds", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {}, port: duoPort(duoDraft(idleMethod, { state: "opening", generation: 1 })) })));
    assert.equal(host.querySelector(".heading p")?.textContent, "Opening setup window…");
    await act(async () => { vi.advanceTimersByTime(10_000); });
    assert.equal(host.querySelector(".heading p")?.textContent, "Still opening setup window…");
  } finally { vi.useRealTimers(); await act(async () => root.unmount()); host.remove(); }
});

it("Finish setup on the served Duo screen shows its own pending state, and a pending cancellation does not read as finishing", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const complete = { ...idleMethod, state: "complete" as const, attemptId: "00000000-0000-4000-8000-000000000003", ceremonyObserved: true, portalAccepted: true, operatorConfirmed: true };
  const draft = duoDraft(complete);
  let completes = 0, cancels = 0;
  const primary = () => host.querySelector<HTMLButtonElement>(".actions button:last-child");
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "duo", onDashboard() {},
      port: duoPort(draft, { complete: () => { completes++; return new Promise(() => undefined); } }) })));
    assert.equal(primary()?.textContent, "Finish setup");
    await act(async () => { primary()?.click(); primary()?.click(); });
    assert.equal(completes, 1);
    assert.equal(primary()?.textContent, "Finishing…");
    assert.equal(primary()?.getAttribute("aria-busy"), "true");
    await act(async () => root.unmount());
    const second = createRoot(host);
    await act(async () => second.render(createElement(Onboarding, { step: "duo", onDashboard() {},
      port: duoPort(draft, { cancel: () => { cancels++; return new Promise(() => undefined); } }) })));
    const cancel = [...host.querySelectorAll<HTMLButtonElement>(".actions button")].find(button => button.textContent === "Cancel setup");
    assert.ok(cancel);
    await act(async () => cancel.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Cancel setup");
    assert.ok(confirm);
    await act(async () => confirm.click());
    assert.equal(cancels, 1);
    assert.equal(primary()?.textContent, "Finish setup");
    assert.equal(primary()?.hasAttribute("aria-busy"), false);
    assert.equal(cancel.textContent, "Cancelling…");
    assert.equal(cancel.getAttribute("aria-busy"), "true");
    await act(async () => second.unmount());
  } finally { host.remove(); }
});
