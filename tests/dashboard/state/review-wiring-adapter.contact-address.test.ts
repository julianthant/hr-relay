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
  const option = document.querySelector<HTMLElement>(`[data-slot="select-content"][data-open] [role="option"][data-value="${kind}"]`);
  assert.ok(option);
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    option.click();
    await vi.advanceTimersByTimeAsync(30);
  });
  assert.equal(addressMode(host).dataset.value, kind);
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
  assert.ok(button(host, "Discard changes"));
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
  { startingMode: "a saved separate address", savedMode: "explicit", repairPath: "contact.address1", repairedAddress: "1 Example Street" },
])("holds a newly conflicting mode choice from $startingMode until repaired", async ({ savedMode, repairPath, repairedAddress }) => {
  const world = editorWorld(), host = await mountEditor(world);
  await act(async () => world.externalChange({ "employee.address1": "1 Example Street", "contact.address1": "2 Example Street",
    ...(savedMode === "" ? {} : { "contactAddress.kind": savedMode }) }));
  assert.equal(addressMode(host).dataset.value, savedMode);
  await chooseAddressMode(host, "same-as-employee");
  await saveEdits();
  assert.equal(world.commands.length, 0);
  assert.equal(addressMode(host).dataset.value, "same-as-employee");
  assert.match(host.textContent ?? "", /Record 1: Make Reviewed contact address match the address under Emergency Information or Employee/u);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.ok(button(host, "Discard changes"));
  assert.equal(host.querySelectorAll('[aria-label="Record selection"] [role="checkbox"]').length, 0);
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
it("discards only the waiting record's draft, then saves the other record's edit", () => discardWaitingDraft(false));
it("keeps focus in the second record when the operator moves there before the discard frame", () => discardWaitingDraft(true));
async function discardWaitingDraft(moveFocus: boolean) {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  const first = reviewRow(host, 0), second = reviewRow(host, 1);
  const saved = world.page().ocr?.revision.records[0];
  const list = host.querySelector<HTMLElement>('[aria-label="Record review cards"]');
  assert.ok(list);
  await act(async () => changeInput(first, "contact.address1", "2 Example Street"));
  await chooseAddressMode(first, "explicit");
  await saveEdits();
  assert.equal(world.commands.length, 0);
  assert.match(host.textContent ?? "", /Record 1.*Reviewed contact address.*Emergency Information.*Employee/u);
  await act(async () => changeInput(second, "contact.name", "Updated Fixture Contact"));
  await saveEdits();
  assert.equal(world.commands.length, 0);
  const discard = button(host, "Discard changes");
  list.scrollTop = 137;
  discard.focus();
  await act(async () => discard.click());
  assert.equal(addressMode(first).dataset.value, "explicit");
  const field = second.querySelector<HTMLInputElement>('input[name="contact.name"]');
  assert.ok(field && !field.disabled && !discard.isConnected);
  if (moveFocus) field.focus();
  const expected = moveFocus ? field : first.querySelector("[data-ocr-review-heading]");
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  assert.ok(document.activeElement === expected);
  assert.equal(list.scrollTop, 137);
  await saveEdits();
  assert.ok(document.activeElement === expected);
  assert.equal(list.scrollTop, 137);
  assert.equal(world.commands.length, 1);
  const [request] = world.commands;
  assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  const [firstRecord, secondRecord] = world.page().ocr?.revision.records ?? [];
  assert.deepEqual(firstRecord, saved);
  const name = secondRecord.fields.answers.find(answer => answer.path === "contact.name");
  assert.ok(name?.state === "read" && name.raw === "Updated Fixture Contact");
  assert.equal(request.payload.recordId, secondRecord.recordId);
  assert.equal(second.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Updated Fixture Contact");
  assert.equal(first.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled, false);
}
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
  assert.ok(button(host, "Discard changes"));
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address1"]')?.value, "2 Example Street");
});
it("requires an explicit keyboard-accessible mode and country before approval of an older record", async () => {
  const world = editorWorld(false, true, undefined, false), host = await mountEditor(world);
  await act(async () => world.externalChange({ "employee.address1": "1 Example Street" }));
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
  assert.deepEqual(request.payload.contactAddress, { kind: "explicit", fields: { address1: "1 Example Street", address2: "Unit 2", city: null, state: null, postalCode: null, country: "Canada" } });
  assertFixedMode(host, "explicit");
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
it.each([
  { from: "same-as-employee", to: "explicit", firstSaved: false, expectedStreet: "" },
  { from: "same-as-employee", to: "explicit", firstSaved: true, expectedStreet: "" },
  { from: "explicit", to: "same-as-employee", firstSaved: false, expectedStreet: "1 Example Street" },
  { from: "explicit", to: "same-as-employee", firstSaved: true, expectedStreet: "1 Example Street" },
] as const)("switches $from to $to with prior autosave $firstSaved", async ({ from, to, firstSaved, expectedStreet }) => {
  const world = editorWorld(), host = await mountEditor(world);
  await act(async () => world.externalChange({ "employee.employeeId": "10800000", "employee.address1": "1 Example Street" }));
  const row = reviewRow(host, 0);
  const include = reviewRow(host, 1).querySelector<HTMLButtonElement>('[role="checkbox"]');
  assert.ok(include);
  await act(async () => include.click());
  await saveEdits();
  await chooseAddressMode(row, from);
  await act(async () => {
    changeInput(row, "contactAddress.fields.address2", "Unit 2");
    changeInput(row, "contactAddress.fields.country", "Canada");
  });
  if (firstSaved) {
    await saveEdits();
    assert.equal(world.page().ocr?.revision.records[0].contactAddress?.kind, from);
  } else {
    assert.equal(world.page().ocr?.revision.records[0].contactAddress, undefined);
  }
  await chooseAddressMode(row, to);
  assert.equal(row.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address1"]')?.value, expectedStreet);
  assert.equal(row.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address2"]')?.value, "");
  assert.equal(row.querySelector<HTMLInputElement>('input[name="contactAddress.fields.country"]')?.value, "");
  assert.equal(button(host, "Approve records").disabled, true);
  await act(async () => changeInput(row, "contactAddress.fields.country", "Canada"));
  await saveEdits();
  const saved = world.page().ocr?.revision.records[0].contactAddress;
  assert.equal(saved?.kind, to);
  assert.equal(saved?.fields.address1, expectedStreet || null);
  assert.equal(saved?.fields.address2, null);
  assert.equal(button(host, "Approve records").disabled, expectedStreet === "");
});
it("restores the saved choice when switching back before autosave", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  const row = reviewRow(host, 0);
  await chooseAddressMode(row, "same-as-employee");
  await act(async () => {
    changeInput(row, "contactAddress.fields.address1", "2 Example Street");
    changeInput(row, "contactAddress.fields.country", "United States");
  });
  await chooseAddressMode(row, "explicit");
  assert.equal(row.querySelector<HTMLInputElement>('input[name="contactAddress.fields.address1"]')?.value, "1 Example Street");
  const country = row.querySelector<HTMLInputElement>('input[name="contactAddress.fields.country"]');
  assert.equal(country?.value, "Canada");
  const hint = country?.getAttribute("aria-describedby");
  assert.ok(hint);
  assert.match(document.getElementById(hint)?.textContent ?? "", /Match the country in UCPath, for example United States/u);
  await saveEdits();
  const request = world.commands[0];
  assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.deepEqual(request.payload.contactAddress, world.page().ocr?.revision.records[0].contactAddress);
});
function reviewRow(host: HTMLElement, index: number) {
  const row = host.querySelectorAll<HTMLElement>("[data-review-record-id]")[index];
  assert.ok(row);
  return row;
}
async function setReviewedMode(row: HTMLElement, mode: "explicit" | "same-as-employee") {
  await chooseAddressMode(row, mode);
  await act(async () => {
    changeInput(row, "contactAddress.fields.address1", "1 Example Street");
    changeInput(row, "contactAddress.fields.address2", "Unit 2");
    changeInput(row, "contactAddress.fields.country", "Canada");
  });
}
async function conflictingModes(host: HTMLElement) {
  const first = reviewRow(host, 0), second = reviewRow(host, 1);
  await act(async () => changeInput(first, "employee.employeeId", "10800000"));
  await saveEdits();
  await act(async () => changeInput(second, "employee.employeeId", "10800000"));
  await saveEdits();
  assert.equal(button(host, "Approve records").disabled, false);
  await setReviewedMode(second, "same-as-employee");
  await saveEdits();
  return { first, second };
}
function assertConflictRows(host: HTMLElement, rows: readonly HTMLElement[]) {
  const blockers = host.querySelector('[aria-label="Blocking records"]');
  assert.match(blockers?.textContent ?? "", /Record 1 needs review.*Record 2 needs review/u);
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
    await setReviewedMode(second, "explicit");
    assertConflictRows(host, [first, second]);
  } else {
    const include = second.querySelector<HTMLButtonElement>('[role="checkbox"]');
    assert.ok(include);
    await act(async () => include.click());
    assert.equal(host.querySelector('[aria-label="Blocking records"]') === null, true);
  }
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(host.querySelector('[aria-label="Blocking records"]') === null, true);
  assert.equal(button(host, "Approve records").disabled, false);
  await act(async () => button(host, "Approve records").click());
  assert.equal(world.page().ocr?.approvedSnapshots[0]?.records.length, resolution === "correct" ? 2 : 1);
});
it("keeps the conflict visible when the correction save is refused", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world);
  const { first, second } = await conflictingModes(host);
  assertConflictRows(host, [first, second]);
  world.rejectNextSave();
  await setReviewedMode(second, "explicit");
  await saveEdits();
  assert.equal(addressMode(second).dataset.value, "explicit");
  assert.equal(world.page().ocr?.revision.records[1].contactAddress?.kind, "same-as-employee");
  assert.match(second.textContent ?? "", /different emergency contact changes/u);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.ok(button(host, "Discard changes"));
  assert.equal(world.page().ocr?.approvedSnapshots.length, 0);
});
type ShownAddress = Readonly<{ kind: "explicit" | "same-as-employee"; address1: string; address2: string; country: string }>;
const SEPARATE: ShownAddress = { kind: "explicit", address1: "1 Example Street", address2: "Unit 2", country: "Canada" };
const EMPLOYEE: ShownAddress = { kind: "same-as-employee", address1: "2 Example Street", address2: "Unit 3", country: "United States" };
const typeAddress = (row: HTMLElement, key: string, value: string) => act(async () => changeInput(row, `contactAddress.fields.${key}`, value));
const MODE_SWITCHES = [
  { edits: "Address 2 is retyped for the employee address", shown: EMPLOYEE,
    send: (row: HTMLElement) => typeAddress(row, "address2", "Unit 3"),
    during: async (row: HTMLElement) => {
      await chooseAddressMode(row, "same-as-employee");
      await typeAddress(row, "address2", "Unit 3");
      await typeAddress(row, "country", "United States");
    } },
  { edits: "the employee address is switched back", shown: SEPARATE,
    send: (row: HTMLElement) => chooseAddressMode(row, "same-as-employee"), during: (row: HTMLElement) => chooseAddressMode(row, "explicit") },
  { edits: "the mode is switched away and back", shown: SEPARATE,
    send: (row: HTMLElement) => typeAddress(row, "address2", "Unit 3"),
    during: async (row: HTMLElement) => {
      await chooseAddressMode(row, "same-as-employee");
      await chooseAddressMode(row, "explicit");
    } },
];
function assertFixedMode(row: HTMLElement, kind: ShownAddress["kind"]) {
  assert.ok(row.querySelector('button[aria-label="Contact address mode"]') === null);
  const mode = [...row.querySelectorAll("dt")].find(label => label.textContent === "Contact address mode");
  assert.equal(mode?.nextElementSibling?.textContent, kind === "explicit" ? "Separate contact address" : "Use employee address");
}
function assertShown(row: HTMLElement, { kind, ...fields }: ShownAddress, fixed = false) {
  if (fixed) assertFixedMode(row, kind);
  else assert.equal(addressMode(row).dataset.value, kind);
  for (const [key, value] of Object.entries(fields)) assert.equal(row.querySelector<HTMLInputElement>(`input[name="contactAddress.fields.${key}"]`)?.value, value);
}

it.each(MODE_SWITCHES.flatMap(change => (["confirmed", "refused", "unknown"] as const).map(reply => ({ ...change, reply }))))(
  "saves the address on screen when $edits during a save that is $reply", async ({ shown, send, during, reply }) => {
    const world = editorWorld(reply === "unknown", true, undefined, true), host = await mountEditor(world), row = reviewRow(host, 0);
    await act(async () => world.externalChange({ "employee.address1": "2 Example Street" }));
    if (reply === "refused") world.rejectNextSave();
    const release = world.holdReplies();
    world.pauseRefresh();
    await send(row);
    await saveEdits();
    assert.equal(world.commands.length, 1);
    await during(row);
    assertShown(row, shown);
    await act(async () => release());
    await saveEdits();
    assertShown(row, shown, reply === "unknown");
    assert.equal(world.commands.length, 1);
    if (reply === "unknown") await act(async () => button(host, "Check result").click());
    await act(async () => world.resumeRefresh());
    await saveEdits();
    if (reply === "refused") {
      assert.ok(button(host, "Discard changes"));
      await act(async () => changeInput(row, "contact.name", "Updated Fixture Contact"));
    }
    await saveEdits();
    assert.equal(world.commands.length, 2);
    const { kind, ...fields } = shown;
    assert.deepEqual(world.page().ocr?.revision.records[0].contactAddress, { kind, fields: { city: null, state: null, postalCode: null, ...fields } });
    assertShown(row, shown);
  });

it("keeps following the form section after a mode choice until the reviewed address is saved", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world), row = reviewRow(host, 0);
  await chooseAddressMode(row, "same-as-employee");
  await act(async () => changeInput(row, "employee.address1", "3 Example Street"));
  assertShown(row, { kind: "same-as-employee", address1: "3 Example Street", address2: "", country: "" });
  await saveEdits();
  assert.equal(world.page().ocr?.revision.records[0].contactAddress?.fields.address1, "3 Example Street");
});

it("waits for autosave when focus moves to the open mode list's popup", async () => {
  const world = editorWorld(false, true, undefined, true), host = await mountEditor(world), row = reviewRow(host, 0);
  await typeAddress(row, "address2", "Unit 3");
  await act(async () => addressMode(row).click());
  const popup = document.querySelector<HTMLElement>('[data-slot="select-content"][data-open]');
  assert.ok(popup);
  await act(async () => row.querySelector('input[name="contactAddress.fields.address2"]')?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: popup })));
  assert.equal(world.commands.length, 0);
  await saveEdits();
  assert.equal(world.commands.length, 1);
});
