// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Banner, FailureNotice } from "../../../../src/dashboard/ds/ui.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(element));
  return host;
}

function named(host: HTMLElement, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(button => button.textContent === label);
  assert.ok(found, label);
  return found;
}

async function shown(props: ComponentProps<typeof FailureNotice>): Promise<string> {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(FailureNotice, props)));
  assert.equal(host.querySelector("[title]") === null, true, "nothing is left to a hover title");
  const text = host.querySelector('[role="alert"] > div > div + div')?.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}
const button = (label: string) => ({ label, onClick: () => undefined });

it("says a failure in one unboxed line that screen readers hear, with its action as a link button", async () => {
  const retry = vi.fn();
  const host = await mount(createElement(FailureNotice, { sentence: "Could not load runs", detail: "Relay is busy.", action: { label: "Retry", onClick: retry } }));
  const notice = host.querySelector('[role="alert"]');
  assert.ok(notice);
  assert.doesNotMatch(notice.className, /(?:^| )(?:border|rounded|bg)-?/u);
  assert.match(notice.textContent ?? "", /^Could not load runs\. Relay is busy\./u);
  const action = named(host, "Retry");
  assert.equal(action.dataset["variant"], "link");
  await act(async () => action.click());
  assert.equal(retry.mock.calls.length, 1);
});

it("keeps the facts behind a notice closed until Details is pressed", async () => {
  const host = await mount(createElement(Banner, { tone: "warning", title: "Relay refused this step.", more: "Reason code X" }, "Nothing was saved."));
  assert.match(host.querySelector('[role="status"]')?.textContent ?? "", /Relay refused this step\. Nothing was saved\./u);
  assert.doesNotMatch(host.textContent ?? "", /Reason code X/u);
  const details = named(host, "Details");
  assert.equal(details.getAttribute("aria-expanded"), "false");
  await act(async () => details.click());
  assert.equal(details.getAttribute("aria-expanded"), "true");
  assert.match(host.textContent ?? "", /Reason code X/u);
});

it("offers no Details when there is nothing behind the notice", async () => {
  const host = await mount(createElement(Banner, { title: "12 records" }));
  assert.equal(host.querySelectorAll("button").length, 0);
});

it.each([
  ["the next step", { sentence: "A check failed. Fix it in Checks." }, "A check failed. Fix it in Checks."],
  ["a step without a button", { sentence: "Could not load the earlier run. Try again." }, "Could not load the earlier run. Try again."],
  ["no step that Retry repeats", { sentence: "Could not load the earlier run. Try again.", action: button("Retry") }, "Could not load the earlier run."],
  ["no step that repeats the button's own words", { sentence: "The last check is out of date. Check again.", action: button("Check again") }, "The last check is out of date."],
  ["the retry step beside a button that does not retry", { sentence: "Reply unavailable. Try again.", action: button("Open Settings") }, "Reply unavailable. Try again."],
  ["a different step beside a button", { sentence: "Settings are unavailable. Reload Settings before checking again.", action: button("Check again") },
    "Settings are unavailable. Reload Settings before checking again."],
])("shows %s", async (_case, props, expected) => {
  expect(await shown(props)).toBe(expected);
});

it("shows Retry in a row as an icon at the right end, named Retry", async () => {
  const retry = vi.fn();
  const host = await mount(createElement(FailureNotice, { form: "row", sentence: "Could not read Roster", action: { label: "Retry", onClick: retry } }));
  assert.equal(host.querySelector('[role="alert"]')?.textContent, "Could not read Roster");
  const action = host.querySelector<HTMLButtonElement>('[role="alert"] button');
  assert.equal(action?.getAttribute("aria-label"), "Retry");
  assert.equal(action?.parentElement?.lastElementChild === action, true);
  assert.ok(action?.previousElementSibling?.classList.contains("flex-1"));
  await act(async () => action?.click());
  assert.equal(retry.mock.calls.length, 1);
});

it("keeps the words of any other action in a row", async () => {
  const host = await mount(createElement(FailureNotice, { form: "row", sentence: "Already in the queue", action: button("Go to queue") }));
  assert.equal(named(host, "Go to queue").dataset["variant"], "link");
  assert.ok(named(host, "Go to queue").previousElementSibling?.classList.contains("flex-1"));
});

it("fills an empty page with an icon, one line and a button that says Retry", async () => {
  const host = await mount(createElement(FailureNotice, { empty: true, sentence: "Could not load review", action: button("Retry") }));
  assert.equal(host.querySelector('[role="alert"] span')?.textContent, "Could not load review");
  assert.ok(host.querySelector('[role="alert"] svg'));
  assert.equal(named(host, "Retry").dataset["variant"], "secondary");
});
