// @vitest-environment jsdom
import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { Onboarding } from "../../../../src/dashboard/surfaces/shell/onboarding.js";
import { signInProblems, type ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
it("cancels sign-up from its footer only after confirmation and never repeats an unknown cancellation", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "closed" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const,
    methods: { key: method } };
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  const unavailable = async () => ({ state: "refused" as const, code: "PROFILE_AUTHORITY_UNAVAILABLE" as const });
  let cancellations = 0, reopens = 0;
  const port: ServedOnboardingPort = { readRevision: 1, reopenBrowser: async () => { reopens++; return onboarding; }, onboarding,
    complete: unused, cancelDuo: unused, start: unused, confirmDuo: unused, showBrowser: unavailable, openPortal: unavailable,
    async cancel() { cancellations++; throw new Error("lost cancellation response"); } };
  const button = (scope: ParentNode, text: string) => { const button = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text); assert.ok(button); return button; };
  try {
    await act(async () => root.render(createElement(Onboarding, { port, step: "duo", onDashboard() { assert.fail("cannot finish"); } })));
    assert.equal(host.querySelector(".heading h1")?.textContent, "Set up Duo");
    assert.ok(host.querySelector(".heading p")?.textContent === "Select Reopen to continue setup");
    const cancel = button(host.querySelector("footer")!, "Cancel setup");
    await act(async () => cancel.click());
    assert.equal(cancellations, 0);
    await act(async () => button(document, "Keep setting up").click());
    assert.equal(cancellations, 0);
    await vi.waitFor(() => assert.ok(document.activeElement === cancel));
    await act(async () => cancel.click());
    await act(async () => button(document.querySelector('[role="dialog"]')!, "Cancel setup").click());
    assert.equal(cancellations, 1); assert.equal(cancel.disabled, true);
    await act(async () => cancel.click());
    assert.equal(cancellations, 1);
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "No reply from Relay, reload to check");
    await vi.waitFor(() => assert.ok(document.activeElement === host.querySelector('[role="alert"] > [tabindex="-1"]')));
    const reopen = button(host.querySelector("footer")!, "Reopen"); assert.equal(reopen.disabled, true);
    const skip = host.querySelector<HTMLAnchorElement>("a.skip");
    assert.ok(skip);
    skip.focus();
    assert.ok(document.activeElement === skip);
    const refreshed = { ...port, onboarding: { ...onboarding }, cancel: port.cancel.bind(port), reopenBrowser: port.reopenBrowser.bind(port) };
    await act(async () => root.render(createElement(Onboarding, { port: refreshed, step: "duo", onDashboard() { assert.fail("cannot finish"); } })));
    assert.ok(document.activeElement === skip);
    const refreshedReopen = button(host.querySelector("footer")!, "Reopen");
    assert.equal(refreshedReopen.disabled, true);
    await act(async () => refreshedReopen.click());
    assert.equal(reopens, 0);
    assert.equal(cancellations, 1);
    for (const unproved of [{ ...port, readRevision: 2, unavailable: true }, { ...port, readRevision: 2, onboarding: { ...onboarding, profileId: "00000000-0000-4000-8000-000000000003" } }]) {
      await act(async () => root.render(createElement(Onboarding, { port: unproved, step: "duo", onDashboard() { assert.fail("cannot finish"); } })));
      assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, true);
    }
    await act(async () => root.render(createElement(Onboarding, { port: { ...port, readRevision: 2 }, step: "duo", onDashboard() { assert.fail("cannot finish"); } })));
    assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, false);
    await act(async () => button(host.querySelector("footer")!, "Reopen").click());
    assert.equal(reopens, 1); assert.equal(cancellations, 1);
    assert.equal(button(host.querySelector("footer")!, "Cancel setup").disabled, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("classifies served session states into failures that still apply and the answer to the last setup request", () => {
  assert.deepEqual(signInProblems({ state: "refused", code: "PROFILE_ALREADY_SET_UP" }, true), { problem: operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE"), signInProblem: undefined });
  assert.deepEqual(signInProblems({ state: "cancelling", operationId: "00000000-0000-4000-8000-000000000001" }, false), { problem: operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"), signInProblem: undefined });
  assert.deepEqual(signInProblems({ state: "signed-out", signUpRequired: false, logoutIncomplete: true }, false), { problem: operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE"), signInProblem: undefined });
  assert.deepEqual(signInProblems({ state: "signed-out", signUpRequired: false }, false), { problem: undefined, signInProblem: undefined });
});

it("uses the served counts in logout and account-switch refusals", () => {
  const busyCounts = { runs: 1, writes: 0, duo: 0, artifacts: 2, children: 0, commands: 0 };
  assert.deepEqual(signInProblems({ state: "refused", code: "PROFILE_LOGOUT_BLOCKED", busyCounts }, false), {
    problem: `${operatorFailureSentence("PROFILE_LOGOUT_BLOCKED")} Busy with 1 run, 2 artifacts.`, signInProblem: undefined,
  });
  assert.deepEqual(signInProblems({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts }, false), {
    problem: undefined, signInProblem: `${operatorFailureSentence("PROFILE_TRANSITION_BLOCKED")} Busy with 1 run, 2 artifacts.`,
  });
});
