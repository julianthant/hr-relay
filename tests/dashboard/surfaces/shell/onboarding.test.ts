// @vitest-environment jsdom
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { Onboarding } from "../../../../src/dashboard/surfaces/shell/onboarding.js";
import { createServedOnboardingPort, signInProblems, validateOnboarding, type ServedOnboardingPort, type OnboardingStep } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { usePublicProfileSession } from "../../../../src/dashboard/surfaces/shell/onboarding-session-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
async function typeSignup(host: HTMLElement, fields: string[][]) {
  for (const [name, value] of fields) {
    if (name === "ucpathUsername") await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`); assert.ok(input, name);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

it("explains an existing profile on duplicate sign-up and offers Log in", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ state: "refused", code: "PROFILE_OTHER_EMAIL" }) });
  const port = createServedOnboardingPort(client, () => {});
  function Probe() {
    const [step, onStep] = useState<OnboardingStep>("signup");
    return createElement(Onboarding, { step, onStep, port, onDashboard() {} });
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await typeSignup(host, [["firstName", "Fixture"], ["lastName", "Operator"], ["email", "fixture@ucsd.edu"], ["password", "disposable-fixture-password"], ["ucpathUsername", "ucpath-sso"], ["ucpathPassword", "ucpath-fixture-password"]]);
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "This email already has a profile here. Log in to continue.");
    const login = [...host.querySelectorAll("a")].find(link => link.textContent === "Log in"); assert.ok(login);
    assert.ok(!host.querySelector(".progress"));
    await act(async () => login.click());
    assert.equal(host.querySelector("h1")?.textContent, "Log in to Relay");
    assert.equal(host.querySelector("h1")?.classList.contains("outline-none"), true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps form drafts across wizard and router navigation without retaining passwords", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let navigate!: (step: OnboardingStep) => void;
  const port = createServedOnboardingPort(createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("not called"); } }), () => {});
  function Probe() { const [step, onStep] = useState<OnboardingStep>("signup"); navigate = onStep; return createElement(Onboarding, { step, onStep, port, onDashboard() {} }); }
  const input = (name: string) => { const field = host.querySelector<HTMLInputElement>(`input[name="${name}"]`); assert.ok(field); return field; };
  try {
    await act(async () => root.render(createElement(Probe)));
    for (const [name, value] of [["firstName", "Alex"], ["lastName", "Rivera"], ["email", "alex.rivera@ucsd.edu"], ["password", "Relay-demo-42"]] as const) {
      await act(async () => { const field = input(name); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await act(async () => navigate("login"));
    for (const [name, value] of [["email", "other@ucsd.edu"], ["password", "Another-demo-42"]] as const) {
      await act(async () => { const field = input(name); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await act(async () => navigate("signup"));
    assert.equal(input("firstName").value, "Alex");
    assert.equal(input("email").value, "alex.rivera@ucsd.edu");
    assert.equal(input("password").value, "");
    await act(async () => navigate("login"));
    assert.equal(input("email").value, "other@ucsd.edu");
    assert.equal(input("password").value, "");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("uses server authentication for Duo access and keeps a refused served login on its form", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const transitions: string[] = [];
  const port: ServedOnboardingPort = { reopenBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), resume: async () => { throw new Error("not called"); }, showBrowser: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), openPortal: async () => ({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }), validate: (step, details) => validateOnboarding(step, details),
    async complete() { throw new Error("not called"); }, async cancel() { throw new Error("not called"); }, async cancelDuo() { throw new Error("not called"); },
    async start() { throw new Error("not called"); }, async confirmDuo() { throw new Error("not called"); },
    async submit() { return { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" }; } };
  const props = { port, onStep: (step: OnboardingStep) => { transitions.push(step); }, onDashboard() { transitions.push("dashboard"); } };
  try {
    await act(async () => root.render(createElement(Onboarding, { ...props, step: "duo", authenticated: false })));
    assert.match(host.textContent ?? "", /Start with your details/);
    await act(async () => root.render(createElement(Onboarding, { ...props, step: "duo", authenticated: true })));
    assert.equal(host.querySelector("h1")?.textContent, "Set up Duo");
    assert.match(host.textContent ?? "", /Could not show the setup browser/);
    assert.doesNotMatch(host.textContent ?? "", /Start with your details/);
    await act(async () => root.render(createElement(Onboarding, { ...props, step: "login", authenticated: false })));
    for (const [name, value] of [["email", "fixture@ucsd.edu"], ["password", "disposable-fixture-password"]]) {
      await act(async () => { const field = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(host.querySelector<HTMLInputElement>('input[name="password"]')!.value, "", "a refused login clears the submitted password");
    assert.ok(host.querySelector('[role="alert"]')?.textContent);
    assert.deepEqual(transitions, []);
    assert.doesNotMatch(host.textContent ?? "", /Demo:/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["refusal", "transport"] as const)("shows the served catalog refusal and identifies %s failures", async failure => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () => {
    if (failure === "transport") throw new Error("fixture offline");
    return Response.json({ state: "error", code: "PROFILE_TRANSITION_BLOCKED", message: "private server cause must not be displayed", retryable: false }, { status: 409 });
  } });
  const port = createServedOnboardingPort(client, () => {});
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "signup", onStep() {}, onDashboard() {}, port })));
    assert.doesNotMatch(host.textContent ?? "", /Claim existing data|Reopen profile|Return to your profile/);
    await typeSignup(host, [["firstName", "Fresh"], ["lastName", "Fixture"], ["email", "fresh@ucsd.edu"], ["password", "disposable-password"], ["ucpathUsername", "ucpath-sso"], ["ucpathPassword", "ucpath-password"]]);
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(host.querySelector(".form-error")?.textContent, operatorFailureSentence(failure === "refusal" ? "PROFILE_TRANSITION_BLOCKED" : "PROFILE_CONNECTION_FAILED"));
    assert.doesNotMatch(host.textContent ?? "", /private server cause/);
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
  const port: ServedOnboardingPort = { readRevision: 1, reopenBrowser: async () => { reopens++; return onboarding; }, resume: async () => { throw new Error("not called"); }, onboarding, validate: validateOnboarding,
    submit: unused, complete: unused, cancelDuo: unused, start: unused, confirmDuo: unused, showBrowser: unavailable, openPortal: unavailable,
    async cancel() { cancellations++; throw new Error("lost cancellation response"); } };
  const button = (scope: ParentNode, text: string) => { const button = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text); assert.ok(button); return button; };
  try {
    await act(async () => root.render(createElement(Onboarding, { port, step: "duo", onStep() { assert.fail("unconfirmed cancellation cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
    assert.match(host.querySelector(".heading p")?.textContent ?? "", /Add your security key/);
    const cancel = button(host.querySelector("footer")!, "Cancel sign-up");
    await act(async () => cancel.click());
    assert.equal(cancellations, 0);
    await act(async () => button(document, "Keep setting up").click());
    assert.equal(cancellations, 0);
    await vi.waitFor(() => assert.equal(document.activeElement === cancel, true));
    await act(async () => cancel.click());
    await act(async () => button(document.querySelector('[role="dialog"]')!, "Cancel sign-up").click());
    assert.equal(cancellations, 1); assert.equal(cancel.disabled, true);
    await act(async () => cancel.click());
    assert.equal(cancellations, 1);
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "No reply from Relay. Reload the page to check.");
    const reopen = button(host.querySelector("footer")!, "Reopen"); assert.equal(reopen.disabled, true);
    for (const unproved of [{ ...port, readRevision: 2, unavailable: true }, { ...port, readRevision: 2, onboarding: { ...onboarding, profileId: "00000000-0000-4000-8000-000000000003" } }]) {
      await act(async () => root.render(createElement(Onboarding, { port: unproved, step: "duo", onStep() { assert.fail("cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
      assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, true);
    }
    await act(async () => root.render(createElement(Onboarding, { port: { ...port, readRevision: 2 }, step: "duo", onStep() { assert.fail("cannot navigate"); }, onDashboard() { assert.fail("cannot finish"); } })));
    assert.equal(button(host.querySelector("footer")!, "Reopen").disabled, false);
    await act(async () => button(host.querySelector("footer")!, "Reopen").click());
    assert.equal(reopens, 1); assert.equal(cancellations, 1);
    assert.equal(button(host.querySelector("footer")!, "Cancel sign-up").disabled, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("resumes the profile still signed in once and keeps the normal login form", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let resumed = 0;
  const port: ServedOnboardingPort = { ...createServedOnboardingPort(createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () => Response.json({ state: "signed-out" }) }), () => {}),
    resume: async () => { resumed++; return { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }; } };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port, resumable: true })));
    assert.equal(resumed, 1);
    assert.equal(host.querySelector("h1")?.textContent, "Log in to Relay");
    assert.equal([...host.querySelectorAll("a")].some(link => link.textContent === "Sign up"), true);
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port })));
    assert.equal(resumed, 1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const kind of ["network", "schema", "protocol"] as const) it(`describes a signup ${kind} failure without mislabeling its cause`, async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const port: ServedOnboardingPort = { ...createServedOnboardingPort(createDashboardClient({ baseUrl: "http://localhost:3938" }), () => {}),
    async submit() { throw new DashboardClientError({ kind, message: "private transport detail" }); } };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "signup", port, onStep() {}, onDashboard() {} })));
    await typeSignup(host, [["firstName", "Alex"], ["lastName", "Rivera"], ["email", "fixture@ucsd.edu"], ["password", "synthetic-password"], ["ucpathUsername", "ucpath-sso"], ["ucpathPassword", "ucpath-synthetic"]]);
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(host.querySelector('[role="alert"]')?.textContent,
      operatorFailureSentence(kind === "network" ? "PROFILE_CONNECTION_FAILED" : "PROFILE_AUTHORITY_UNAVAILABLE"));
    assert.doesNotMatch(host.textContent ?? "", /private transport detail/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows the catalog sentence and no password when the initial profile state is refused", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ state: "refused", code: "DASHBOARD_FRONTEND_NOT_OWNED" }, { status: 403 }) });
  function Probe() {
    const session = usePublicProfileSession(client, true);
    const problem = session.state?.state === "refused" || session.state?.state === "error" ? operatorFailureSentence(session.state.code) : undefined;
    return createElement(Onboarding, { step: "login", port: session.port, problem, onStep() {}, onDashboard() {} });
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(host.querySelector('[role="alert"]')?.textContent, operatorFailureSentence("DASHBOARD_FRONTEND_NOT_OWNED"));
    assert.equal(host.querySelector('input[name="password"]') === null, true);
    assert.equal(host.querySelector("form") === null, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

const typeInto = async (host: HTMLElement, name: string, value: string) => act(async () => {
  const field = host.querySelector<HTMLInputElement>(`input[name="${name}"]`); assert.ok(field);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const loginPort = (submit: ServedOnboardingPort["submit"]): ServedOnboardingPort => ({ ...createServedOnboardingPort(createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("not called"); } }), () => {}), submit });

it("a pending sign-in says so, locks the form and ignores a second submit dispatched before React re-renders", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  let calls = 0;
  const port = loginPort(() => { calls++; return new Promise(() => undefined); });
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port })));
    await typeInto(host, "email", "fixture@ucsd.edu"); await typeInto(host, "password", "fixture-password");
    const form = host.querySelector("form"); assert.ok(form);
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(calls, 1);
    const button = host.querySelector<HTMLButtonElement>('button[type="submit"]'); assert.ok(button);
    assert.equal(button.textContent, "Logging in…");
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute("aria-busy"), "true");
    assert.ok([...host.querySelectorAll("input")].every(input => input.disabled));
    assert.equal(host.querySelector(".text-link")?.getAttribute("aria-disabled"), "true");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

const submitForm = (host: HTMLElement) => act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
const formAlert = (host: HTMLElement) => host.querySelector("form p.form-error")?.textContent;

it("a refused sign-in keeps the email, clears and focuses the password, and clears on typing and on an invalid resubmit", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const port = loginPort(async () => ({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" }));
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port })));
    await typeInto(host, "email", "fixture@ucsd.edu"); await typeInto(host, "password", "wrong-password");
    await submitForm(host);
    assert.equal(formAlert(host), "Wrong email or password");
    assert.equal(host.querySelector<HTMLInputElement>('input[name="email"]')?.value, "fixture@ucsd.edu");
    assert.equal(host.querySelector<HTMLInputElement>('input[name="password"]')?.value, "");
    assert.equal(document.activeElement === host.querySelector('input[name="password"]'), true);
    await submitForm(host);
    assert.equal(formAlert(host), "", "an invalid resubmit leaves only the field error");
    await typeInto(host, "password", "wrong-again"); await submitForm(host);
    assert.equal(formAlert(host), "Wrong email or password");
    await typeInto(host, "password", "x");
    assert.equal(formAlert(host), "");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const [clearedBy, clear] of [
  ["typing", async (host: HTMLElement) => typeInto(host, "email", "a")],
  ["switching to Sign up", async (host: HTMLElement) => {
    const signUp = [...host.querySelectorAll("a")].find(link => link.textContent === "Sign up"); assert.ok(signUp);
    await act(async () => signUp.click());
    assert.equal(host.querySelector("h1")?.textContent, "Create your profile");
  }],
] as const) it(`an error from the session clears on ${clearedBy}`, async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const port = loginPort(async () => { throw new Error("not called"); });
  function Probe() {
    const [step, onStep] = useState<OnboardingStep>("login");
    return createElement(Onboarding, { step, onStep, onDashboard() {}, port, signInProblem: "Wrong email or password" });
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(formAlert(host), "Wrong email or password");
    await clear(host);
    assert.equal(formAlert(host), "");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows a wrong-password answer beside the counted log out wait, and typing clears only the answer", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const waiting = `${operatorFailureSentence("PROFILE_LOGOUT_BLOCKED")} Busy with 1 run.`;
  const port = loginPort(async () => { throw new Error("not called"); });
  const alerts = () => [...host.querySelectorAll("form p.form-error")].map(line => line.textContent);
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port, problem: waiting, signInProblem: "Wrong email or password" })));
    assert.deepEqual(alerts(), [waiting, "Wrong email or password"]);
    await typeInto(host, "email", "fixture@ucsd.edu");
    assert.deepEqual(alerts(), [waiting, ""]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("a failure that still applies stays visible while the operator types", async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const unavailable = operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE");
  const port = { ...loginPort(async () => { throw new Error("not called"); }), unavailable: true };
  try {
    await act(async () => root.render(createElement(Onboarding, { step: "login", onStep() {}, onDashboard() {}, port, problem: unavailable, signInProblem: "Wrong email or password" })));
    assert.equal(formAlert(host), unavailable);
    await typeInto(host, "email", "fixture@ucsd.edu"); await typeInto(host, "password", "x");
    assert.equal(formAlert(host), unavailable);
    assert.equal(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const [code, shown, persists] of [
  ["BROWSER_CLOSURE_UNPROVED", operatorFailureSentence("BROWSER_CLOSURE_UNPROVED"), true],
  ["PROFILE_LOGOUT_BLOCKED", operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"), true],
  ["PROFILE_SIGN_IN_REFUSED", "Wrong email or password", false],
] as const) it(`a served ${code} refusal ${persists ? "stays while the operator types" : "clears when the operator types"}`, async () => {
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ state: "refused", code }) });
  function Probe() {
    const session = usePublicProfileSession(client, true);
    return createElement(Onboarding, { step: "login", port: session.port, onStep() {}, onDashboard() {}, ...signInProblems(session.state, Boolean(session.failure)) });
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await vi.waitFor(() => assert.equal(formAlert(host), shown));
    await typeInto(host, "email", "fixture@ucsd.edu");
    assert.equal(formAlert(host), persists ? shown : "");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("classifies served session states into failures that still apply and the answer to the last sign-in", () => {
  assert.deepEqual(signInProblems({ state: "refused", code: "PROFILE_SIGN_IN_REFUSED" }, true), { problem: operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE"), signInProblem: undefined });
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
