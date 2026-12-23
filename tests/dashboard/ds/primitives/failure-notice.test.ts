// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { FailureNotice } from "../../../../src/dashboard/ds/primitives/failure-notice.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

async function shown(props: ComponentProps<typeof FailureNotice>): Promise<string> {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(FailureNotice, props)));
  assert.equal(host.querySelector("[title]") === null, true, "nothing is left to a hover title");
  const text = host.querySelector('[role="alert"] > span')?.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}
const button = (label: string) => ({ label, onClick: () => undefined });

it.each([
  ["the next step", { sentence: "A check failed. Fix it in Checks." }, "A check failed. Fix it in Checks."],
  ["a step without a button", { sentence: "Couldn't read the earlier run. Try again." }, "Couldn't read the earlier run. Try again."],
  ["no step that Retry repeats", { sentence: "Couldn't read the earlier run. Try again.", action: button("Retry") }, "Couldn't read the earlier run."],
  ["no step that repeats the button's own words", { sentence: "The last check is out of date. Check again.", action: button("Check again") }, "The last check is out of date."],
  ["the retry step beside a button that does not retry", { sentence: "Reply unavailable. Try again.", action: button("Open Settings") }, "Reply unavailable. Try again."],
  ["a different step beside a button", { sentence: "Settings are unavailable. Reload Settings before checking again.", action: button("Check again") },
    "Settings are unavailable. Reload Settings before checking again."],
])("shows %s", async (_case, props, expected) => {
  expect(await shown(props)).toBe(expected);
});
