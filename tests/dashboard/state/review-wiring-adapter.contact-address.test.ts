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

async function chooseAddressMode(host: HTMLElement, kind: "explicit" | "same-as-employee") {
  await act(async () => addressMode(host).click());
  const option = document.querySelector<HTMLElement>(`[role="option"][data-value="${kind}"]`);
  assert.ok(option);
  await act(async () => option.click());
}

const chooseSeparateAddress = (host: HTMLElement) => chooseAddressMode(host, "explicit");

it.each(["text first", "mode first"] as const)("keeps a conflicting address repair local with %s", async order => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  await act(async () => world.externalChange({ "contact.address1": "2 Example Street" }));
  assert.equal(addressMode(host).dataset.value, "");
  const repair = async () => act(async () => changeInput(host, "contactAddress.fields.address1", "2 Example Street"));
  const chooseMode = async () => chooseSeparateAddress(host);
  await (order === "text first" ? repair() : chooseMode());
  await saveEdits();
  assert.equal(world.commands.length, 0);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(host.textContent?.includes("Discard local changes"), false);
  if (order === "text first") {
    assert.match(host.textContent ?? "", /Select the contact address mode/u);
    assert.equal(host.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address1"]')?.value, "2 Example Street");
  } else {
    assert.equal(addressMode(host).dataset.value, "explicit");
  }
  await (order === "text first" ? chooseMode() : repair());
  await saveEdits();
  assert.equal(world.commands.length, 1);
  const request = world.commands[0];
  assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.equal(request.payload.contactAddress?.kind, "explicit");
  assert.equal(request.payload.contactAddress.fields.address1, "2 Example Street");
});

it.each([
  { startingMode: "no saved mode", savedMode: "", repairPath: "contact.address1", repairedAddress: "1 Example Street" },
  { startingMode: "a saved separate address", savedMode: "explicit", repairPath: "employee.address1", repairedAddress: "2 Example Street" },
])("holds a newly conflicting mode choice from $startingMode until repaired", async ({ savedMode, repairPath, repairedAddress }) => {
  const world = editorWorld(), host = await mountEditor(world);
  await act(async () => world.externalChange({ "employee.address1": "1 Example Street", "contact.address1": "2 Example Street",
    ...(savedMode === "" ? {} : { "contactAddress.kind": savedMode }) }));
  assert.equal(addressMode(host).dataset.value, savedMode);

  await chooseAddressMode(host, "same-as-employee");
  await saveEdits();
  assert.equal(world.commands.length, 0);
  assert.equal(addressMode(host).dataset.value, "same-as-employee");
  assert.match(host.textContent ?? "", /Resolve the conflicting contact address fields/u);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(host.textContent?.includes("Discard local changes"), false);

  await act(async () => changeInput(host, repairPath, repairedAddress));
  await saveEdits();
  assert.equal(world.commands.length, 1);
  const request = world.commands[0];
  assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.equal(request.payload.contactAddress?.kind, "same-as-employee");
  assert.equal(request.payload.contactAddress.fields.address1, repairedAddress);
  assert.deepEqual(world.page().ocr?.revision.records[0].contactAddress, request.payload.contactAddress);
  assert.equal(addressMode(host).dataset.value, "same-as-employee");
});

it("keeps a waiting address draft blocked when the saved review changes", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  await act(async () => world.externalChange({ "contact.address1": "2 Example Street" }));
  await act(async () => changeInput(host, "contactAddress.fields.address1", "2 Example Street"));
  await saveEdits();
  await act(async () => world.externalChange({ "contact.name": "Updated Fixture Contact" }));
  await saveEdits();
  assert.equal(world.commands.length, 0);
  assert.equal(addressMode(host).disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.ok(button(host, "Discard local changes"));
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address1"]')?.value, "2 Example Street");
});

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

function reviewRow(host: HTMLElement, index: number) {
  const row = host.querySelectorAll<HTMLElement>("[data-review-record-id]")[index];
  assert.ok(row);
  return row;
}

async function conflictingModes(host: HTMLElement) {
  const first = reviewRow(host, 0), second = reviewRow(host, 1);
  await act(async () => changeInput(first, "employee.employeeId", "10800000"));
  await saveEdits();
  await act(async () => changeInput(second, "employee.employeeId", "10800000"));
  await saveEdits();
  assert.equal(button(host, "Approve records").disabled, false);
  await chooseAddressMode(second, "same-as-employee");
  await saveEdits();
  return { first, second };
}

function assertConflictRows(host: HTMLElement, rows: readonly HTMLElement[]) {
  const blockers = host.querySelector('[aria-label="Blocking records"]');
  assert.match(blockers?.textContent ?? "", /Record 1.*different emergency contact changes.*Record 2.*different emergency contact changes/u);
  assert.doesNotMatch(blockers?.textContent ?? "", /10800000|Example, Avery|Example, Robin/u);
  for (const row of rows) {
    assert.match(row.textContent ?? "", /different emergency contact changes/u);
    assert.equal(addressMode(row).disabled, false);
  }
}

it.each(["correct", "deselect"] as const)("blocks different address modes for one person, then approves after %s", async resolution => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  const { first, second } = await conflictingModes(host);
  const records = world.page().ocr?.revision.records;
  assert.ok(records?.[0].contactAddress && records[1].contactAddress);
  assert.deepEqual(records[0].contactAddress.fields, records[1].contactAddress.fields);
  assert.notEqual(records[0].contactAddress.kind, records[1].contactAddress.kind);
  assert.equal(button(host, "Approve records").disabled, true);
  assertConflictRows(host, [first, second]);
  if (resolution === "correct") {
    await chooseAddressMode(second, "explicit");
    assert.match(host.querySelector('[aria-label="Blocking records"]')?.textContent ?? "", /different emergency contact changes/u);
  } else {
    const include = second.querySelector<HTMLButtonElement>('[role="checkbox"]');
    assert.ok(include);
    await act(async () => include.click());
    assert.equal(host.querySelector('[aria-label="Blocking records"]'), null);
  }
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(host.querySelector('[aria-label="Blocking records"]'), null);
  assert.equal(button(host, "Approve records").disabled, false);
  await act(async () => button(host, "Approve records").click());
  assert.equal(world.page().ocr?.approvedSnapshots[0]?.records.length, resolution === "correct" ? 2 : 1);
});

it("keeps the conflict visible when the correction save is refused", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  const { first, second } = await conflictingModes(host);
  assertConflictRows(host, [first, second]);
  world.rejectNextSave();
  await chooseAddressMode(second, "explicit");
  await saveEdits();
  assert.equal(addressMode(second).dataset.value, "explicit");
  assert.equal(world.page().ocr?.revision.records[1].contactAddress?.kind, "same-as-employee");
  assert.match(second.textContent ?? "", /different emergency contact changes/u);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.ok(button(host, "Discard local changes"));
  assert.equal(world.page().ocr?.approvedSnapshots.length, 0);
});
