// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { LogDecisionBlock } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { typeFocusedDate } from "../../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../../support/helpers/dashboard/mouse-press.js";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const send = (actionKey: string) => ({ via: "action" as const, actionKey });
const served = (extra: Record<string, unknown>, options: unknown[]) => RunDecisionWireSchema.parse({ type: "write-parked", title: "Did it save?", options, ...extra });
const render = async (decision: ReturnType<typeof served>) => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(LogDecisionBlock, { decision: { title: decision.title, state: "parked", served: decision }, onAnswer: () => undefined })));
  return { host, done: async () => { await act(async () => root.unmount()); host.remove(); } };
};

it("prefills a served text input with the rejected value", async () => {
  const { host, done } = await render(served({ type: "correct-value", title: "Enter the EID" }, [{ id: "retry-with-value", label: "Enter EID", hint: "Start again.", send: { via: "start-plan" },
    input: { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$", prefill: "1003187" } }]));
  try {
    assert.equal(host.querySelector("h4")?.textContent, "Enter the EID");
    assert.equal(host.querySelector<HTMLInputElement>("input")?.value, "1003187");
    assert.equal([...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Enter EID")?.disabled, true, "the rejected value does not match the pattern");
  } finally { await done(); }
});

it("types into the served date after one press there while its calendar is open", async () => {
  const { host, done } = await render(served({ title: "Enter the start date" }, [{ id: "use-date", label: "Use date", recommended: true, send: send("a"), input: { kind: "date", label: "Start date" } }]));
  try {
    await act(async () => host.querySelector<HTMLElement>('button[aria-label="Choose start date"]')?.click());
    await settleFocus();
    assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
    const day = host.querySelector<HTMLElement>('[role="spinbutton"][data-type="day"]');
    assert.ok(day, "the served date has no day");
    await pressMouse(day);
    assert.ok(document.querySelector('[role="grid"]') === null, "the calendar stayed open");
    await typeFocusedDate(["2", "0"]);
    assert.equal(day.textContent, "20");
  } finally {
    await done();
  }
});
