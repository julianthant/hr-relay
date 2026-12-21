// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { button, changeInput, editorWorld, mountEditorHost, saveEdits, stubEditorGlobals } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

let root: Root | undefined;
beforeEach(stubEditorGlobals);
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const mountEditor = (world: ReturnType<typeof editorWorld>) => mountEditorHost(world, host => (root = createRoot(host)));

function addressMode(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Contact address mode"]');
  assert.ok(trigger);
  return trigger;
}

it("requires an explicit keyboard-accessible mode and country before approval of an older record", async () => {
  const world = editorWorld(false, true, undefined, false), host = await mountEditor(world);
  await act(async () => changeInput(host, "employee.employeeId", "10800000"));
  await saveEdits();
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1];
  assert.ok(second);
  await act(async () => second.click());
  await saveEdits();
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(addressMode(host).dataset.value, "");
  const trigger = addressMode(host);
  trigger.focus();
  assert.equal(document.activeElement === trigger, true);
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
  const option = document.querySelector<HTMLElement>('[role="option"][data-value="same-as-employee"]');
  assert.ok(option);
  await act(async () => option.click());
  await saveEdits();
  assert.equal(addressMode(host).dataset.value, "same-as-employee");
  assert.equal(button(host, "Approve records").disabled, true);
  await act(async () => {
    changeInput(host, "contactAddress.fields.country", "Canada");
    changeInput(host, "contactAddress.fields.address2", "Unit 2");
  });
  await saveEdits();
  assert.equal(button(host, "Approve records").disabled, false);
  assert.equal(world.commands.every(request => request.family === "ocr-review"), true);
  assert.equal(world.page().ocr?.approvedSnapshots.length, 0);
});

it("recovers a phone-only lost reply with the original address and restores it on reopen", async () => {
  const world = editorWorld(true, true, undefined, true), host = await mountEditor(world);
  await act(async () => changeInput(host, "contact.cellPhone", "3105550100"));
  await saveEdits();
  const request = world.commands[0];
  assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.deepEqual(request.payload.contactAddress, { kind: "explicit", fields: { address1: null, address2: "Unit 2", city: null, state: null, postalCode: null, country: "Canada" } });
  assert.equal(addressMode(host).disabled, true);
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  const reopened = await mountEditor(world);
  await act(async () => button(reopened, "Check result").click());
  await saveEdits();
  assert.equal(world.commands.length, 1);
  assert.equal(addressMode(reopened).disabled, false);
  assert.equal(addressMode(reopened).dataset.value, "explicit");
  assert.equal(reopened.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address2"]')?.value, "Unit 2");
  assert.equal(reopened.querySelector<HTMLInputElement>('input[name="contactAddress.fields.country"]')?.value, "Canada");
});
