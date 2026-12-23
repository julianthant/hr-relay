// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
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

it("says a failure in one unboxed line that screen readers hear, with its action as a link button", async () => {
  const retry = vi.fn();
  const host = await mount(createElement(FailureNotice, { sentence: "Couldn't load runs.", detail: "Relay is busy.", action: { label: "Retry", onClick: retry } }));
  const notice = host.querySelector('[role="alert"]');
  assert.ok(notice);
  assert.doesNotMatch(notice.className, /(?:^| )(?:border|rounded|bg)-?/u);
  assert.match(notice.textContent ?? "", /^Couldn't load runs\. Relay is busy\./u);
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
