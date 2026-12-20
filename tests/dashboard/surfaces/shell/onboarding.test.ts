// @vitest-environment jsdom
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { Onboarding } from "../../../../src/dashboard/surfaces/shell/onboarding.js";
import { createServedOnboardingPort, signInProblems, validateOnboarding, type ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
async function typeSignup(host: HTMLElement, fields: string[][]) {
  for (const [name, value] of fields) {
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`); assert.ok(input, name);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

it("focuses the first missing setup field and locks one four-field submission until refusal", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const reply = Promise.withResolvers<Response>();
  const requests: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(typeof init?.body === "string" ? init.body : "null"));
    return reply.promise;
  } });
  const port = createServedOnboardingPort(client, () => {});
  const details = { firstName: "Test", lastName: "Operator", ucpathUsername: "fixture", ucpathPassword: "synthetic" };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "setup", port, onStep: () => assert.fail(), onDashboard: () => assert.fail() })));
    assert.equal(document.activeElement, host.querySelector("h1"));
    assert.doesNotMatch(host.textContent ?? "", /Log in|Sign up|Work email/u);
    const form = host.querySelector("form")!;
    await act(async () => form.requestSubmit());
    assert.equal(document.activeElement, form.elements.namedItem("firstName"));
    assert.equal(form.querySelectorAll('[aria-invalid="true"]').length, 4);
    await typeSignup(host, Object.entries(details));
    await act(async () => {
      form.requestSubmit();
      form.requestSubmit();
    });
    assert.deepEqual(requests, [details]);
    assert.equal(form.querySelector("button[type=submit]")?.getAttribute("aria-busy"), "true");
    await act(async () => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await act(async () => reply.resolve(Response.json({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED" })));
    assert.equal(form.querySelector('[role="alert"]')?.textContent, operatorFailureSentence("PROFILE_TRANSITION_BLOCKED"));
    assert.equal(form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled, false);
    assert.equal(document.activeElement, form.querySelector("button[type=submit]"));
    await typeSignup(host, [["firstName", "New"]]);
    assert.equal(form.querySelector('[role="alert"]')?.textContent, "");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("cancels sign-up from its footer only after confirmation and never repeats an unknown cancellation", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const method = { state: "idle" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const onboarding = { browser: { state: "closed" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "duo" as const,
    methods: { key: method } };
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };
  const unavailable = async () => ({ state: "refused" as const, code: "PROFILE_AUTHORITY_UNAVAILABLE" as const });
  let cancellations = 0, reopens = 0;
  const port: ServedOnboardingPort = { readRevision: 1, reopenBrowser: async () => { reopens++; return onboarding; }, onboarding, validate: validateOnboarding,
    submit: unused, complete: unused, cancelDuo: unused, start: unused, confirmDuo: unused, showBrowser: unavailable, openPortal: unavailable,
    async cancel() { cancellations++; throw new Error("lost cancellation response"); } };
  const button = (scope: ParentNode, text: string) => { const button = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text); assert.ok(button); return button; };
  try {
    await act(async () => root.render(createElement(Onboarding, { port, step: "duo", onStep() { assert.fail("unconfirmed cancellation cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
    assert.match(host.querySelector(".heading p")?.textContent ?? "", /Add your security key/);
    const cancel = button(host.querySelector("footer")!, "Cancel setup");
    await act(async () => cancel.click());
    assert.equal(cancellations, 0);
    await act(async () => button(document, "Keep setting up").click());
    assert.equal(cancellations, 0);
    await vi.waitFor(() => assert.equal(document.activeElement === cancel, true));
    await act(async () => cancel.click());
    await act(async () => button(document.querySelector('[role="dialog"]')!, "Cancel setup").click());
    assert.equal(cancellations, 1); assert.equal(cancel.disabled, true);
    await act(async () => cancel.click());
    assert.equal(cancellations, 1);
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "No reply from Relay. Reload the page to check.");
    await vi.waitFor(() => assert.equal(document.activeElement === host.querySelector('[role="alert"]'), true));
    const reopen = button(host.querySelector("footer")!, "Reopen"); assert.equal(reopen.disabled, true);
    for (const unproved of [{ ...port, readRevision: 2, unavailable: true }, { ...port, readRevision: 2, onboarding: { ...onboarding, profileId: "00000000-0000-4000-8000-000000000003" } }]) {
      await act(async () => root.render(createElement(Onboarding, { port: unproved, step: "duo", onStep() { assert.fail("cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
      assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, true);
    }
    await act(async () => root.render(createElement(Onboarding, { port: { ...port, readRevision: 2 }, step: "duo", onStep() { assert.fail("cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
    assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, false);
    await act(async () => button(host.querySelector("footer")!, "Reopen").click());
    assert.equal(reopens, 1); assert.equal(cancellations, 1);
    assert.equal(button(host.querySelector("footer")!, "Cancel setup").disabled, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const kind of ["network", "schema", "protocol"] as const) it(`describes a signup ${kind} failure without mislabeling its cause`, async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const port: ServedOnboardingPort = { ...createServedOnboardingPort(createDashboardClient({ baseUrl: "http://localhost:3938" }), () => {}),
    async submit() { throw new DashboardClientError({ kind, message: "private transport detail" }); } };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "setup", port, onStep() {}, onDashboard() {} })));
    await typeSignup(host, [["firstName", "Alex"], ["lastName", "Rivera"], ["ucpathUsername", "ucpath-sso"], ["ucpathPassword", "ucpath-synthetic"]]);
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(host.querySelector('[role="alert"]')?.textContent,
      operatorFailureSentence(kind === "network" ? "PROFILE_CONNECTION_FAILED" : "PROFILE_AUTHORITY_UNAVAILABLE"));
    assert.doesNotMatch(host.textContent ?? "", /private transport detail/);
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
