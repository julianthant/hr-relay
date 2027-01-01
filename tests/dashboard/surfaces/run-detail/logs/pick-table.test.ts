// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { logDecisionExamples } from "../../../../support/fixtures/dashboard/log-preview/log-decision-fixture";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const entry = logDecisionExamples.find(item => item.id === "review-candidates")?.entry;
const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const confirm = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Confirm")!;

it("locks the table without an answer handler and resets the pick when the served decision changes", async () => {
  assert.ok(entry?.kind === "decision");
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root?.render(createElement(LogDecisionBlock, { decision: entry.decision, onAnswer: () => undefined })));
  await act(async () => radios()[0].click());
  assert.equal(confirm().disabled, false);
  const served = entry.decision.served;
  const changed = { ...entry.decision, served: { ...served, title: "Which Alex Morgan is this run about? (revised)" } };
  await act(async () => root?.render(createElement(LogDecisionBlock, { decision: changed, onAnswer: () => undefined })));
  assert.equal(radios()[0].getAttribute("aria-checked"), "false");
  await act(async () => root?.render(createElement(LogDecisionBlock, { decision: changed })));
  assert.equal(radios().every(radio => radio.disabled), true); assert.equal(confirm().disabled, true);
});
