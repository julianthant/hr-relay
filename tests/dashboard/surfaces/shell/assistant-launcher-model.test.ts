// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "vitest";
import { askAssistant, assistantOpen, focusAssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";

function addButton(name: string, className: string) {
  const button = document.body.appendChild(document.createElement("button"));
  button.textContent = name;
  button.className = className;
  button.dataset.assistantLauncher = "";
  return button;
}

beforeEach(() => {
  addButton("Ask Relay", "");
  addButton("Assistant", "assistant-launcher");
});

afterEach(() => {
  assistantOpen.set(false);
  document.body.replaceChildren();
});

it("returns focus to the button that opened the assistant", () => {
  assistantOpen.toggle();
  focusAssistantLauncher();
  assert.equal(document.activeElement?.textContent, "Assistant");
  assistantOpen.set(false);
  askAssistant();
  focusAssistantLauncher();
  assert.equal(document.activeElement?.textContent, "Ask Relay");
});

it("returns focus to the floating button once the sheet that opened the assistant is gone", () => {
  askAssistant();
  document.querySelector("button")?.remove();
  focusAssistantLauncher();
  assert.equal(document.activeElement?.textContent, "Assistant");
});
