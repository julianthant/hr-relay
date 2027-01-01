// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { sameSessionAccount } from "../../../../../src/dashboard/surfaces/settings/account/account-session.js";
import { AccountSettings, type AccountPage, type ProfileDetailsChangeRequest, type ProfileDetailsChangeResult } from "../../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const saveProblem = { report: vi.fn(), clear: vi.fn() };
const values = { name: "Jordan Lee", initials: "JL", timekeeper: "Casey Morgan Park", timekeeperInitials: "CMP" };
const account = (over: Partial<typeof values> = {}) => ({ ...values, ...over });
function page(details: AccountPage["details"], shown: typeof values = values, readAccount?: AccountPage["readAccount"]): AccountPage {
  return { values: shown, details, ...(readAccount === undefined ? {} : { readAccount }) };
}
const render = (value: AccountPage) => act(async () => root?.render(createElement(ToastProvider, {
  children: createElement(AccountSettings, { page: value, saveProblem, ucpath: null, deleteAccount: null }),
})));
async function mount(details: AccountPage["details"], readAccount?: AccountPage["readAccount"]): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(page(details, values, readAccount));
}
const pencil = (label: string): HTMLButtonElement | null => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const dialog = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[role="dialog"]');
const input = (label: string): HTMLInputElement => {
  const found = dialog()?.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  assert.ok(found, `input ${label}`);
  return found;
};
const dialogButton = (name: string): HTMLButtonElement => {
  const found = [...(dialog()?.querySelectorAll("button") ?? [])].find(item => item.textContent === name);
  assert.ok(found, `dialog button ${name}`);
  return found;
};
const click = (label: string) => act(async () => { pencil(label)?.click(); });
const press = (name: string) => act(async () => { dialogButton(name).click(); });
async function typeInto(label: string, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(label), value);
    input(label).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const escape = () => act(async () => { dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const text = () => document.body.textContent ?? "";

const FIELDS = [
  { row: "Timekeeper name", pencil: "Edit timekeeper name", title: "Edit timekeeper name", value: "Casey Morgan Park" },
  { row: "Timekeeper initials", pencil: "Edit timekeeper initials", title: "Edit timekeeper initials", value: "CMP" },
] as const;

describe("Settings > Account details rows", () => {
  for (const field of FIELDS) it(`${field.pencil} opens the ${field.title} dialog with the served value, Cancel and Save, and no inline field`, async () => {
    await mount(async () => ({ state: "changed", account: account() }));
    assert.equal(document.body.querySelector("input") === null, true);
    await click(field.pencil);
    assert.ok(dialog()?.textContent?.startsWith(field.title), field.title);
    assert.equal(input(field.row).value, field.value);
    dialogButton("Cancel");
    dialogButton("Save");
  });

  it("keeps stored identity off Account while showing workflow attribution fields", async () => {
    await mount(async () => ({ state: "changed", account: account() }));
    assert.equal(pencil("Edit name") === null, true);
    assert.equal(pencil("Edit initials") === null, true);
    assert.doesNotMatch(text(), /Jordan Lee|Personal details/u);
    assert.match(text(), /Timekeeper nameCasey Morgan Park/u);
    assert.match(text(), /Timekeeper initialsCMP/u);
  });

  it("saves the workflow-specific timekeeper name and initials", async () => {
    const sent: ProfileDetailsChangeRequest[] = [];
    await mount(async request => { sent.push(request); return { state: "changed", account: account() }; });
    for (const [pencilLabel, row, value] of [["Edit timekeeper name", "Timekeeper name", "Alex Kim"], ["Edit timekeeper initials", "Timekeeper initials", "CP"]] as const) {
      await click(pencilLabel);
      await typeInto(row, value);
      await press("Save");
      await settle();
    }
    assert.deepEqual(sent, [{ timekeeperName: "Alex Kim" }, { timekeeperInitials: "CP" }]);
  });

  it("keeps Save off until the value is non-empty and changed, and sends nothing while it is off", async () => {
    const sent: unknown[] = [];
    await mount(async request => { sent.push(request); return { state: "changed", account: account() }; });
    await click("Edit timekeeper initials");
    assert.equal(dialogButton("Save").disabled, true);
    for (const value of ["  ", "CMP", " CMP "]) {
      await typeInto("Timekeeper initials", value);
      assert.equal(dialogButton("Save").disabled, true, `Save with "${value}"`);
    }
    await press("Save");
    await settle();
    assert.deepEqual(sent, []);
    assert.ok(dialog());
    await typeInto("Timekeeper initials", "JQ");
    assert.equal(dialogButton("Save").disabled, false);
  });

  for (const field of FIELDS.filter(item => item.row.includes("nitials"))) it(`keeps the ${field.row} dialog open with the typed value and the reason under the field when a change is refused`, async () => {
    await mount(async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" } satisfies ProfileDetailsChangeResult));
    await click(field.pencil);
    await typeInto(field.row, "!!");
    await press("Save");
    await settle();
    assert.ok(dialog(), "dialog stays open");
    assert.equal(input(field.row).value, "!!");
    assert.equal(dialog()?.querySelector('[role="alert"]')?.textContent, ERROR_CATALOG.PROFILE_INITIALS_REFUSED.text.replace(/\.$/u, ""));
    assert.equal(dialogButton("Save").disabled, false);
    await typeInto(field.row, "AB");
    assert.equal(dialog()?.querySelector('[role="alert"]') === null, true);
  });

  it("starts the timekeeper initials dialog at its field and makes room for a reason only while there is one", async () => {
    await mount(async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" } satisfies ProfileDetailsChangeResult));
    await click("Edit timekeeper initials");
    const parts = () => [...dialog()?.querySelector('[data-slot="dialog-body"]')?.children ?? []]
      .map(part => part.querySelector("input") ? "field" : part.textContent);
    assert.deepEqual(parts(), ["field"]);
    assert.equal(document.activeElement === input("Timekeeper initials"), true);
    await typeInto("Timekeeper initials", "!!");
    await press("Save");
    await settle();
    assert.deepEqual(parts(), [ERROR_CATALOG.PROFILE_INITIALS_REFUSED.text.replace(/\.$/u, ""), "field"]);
    await typeInto("Timekeeper initials", "AB");
    assert.deepEqual(parts(), ["field"]);
  });

  it("keeps a reopened name draft when the previous save returns", async () => {
    const reply = Promise.withResolvers<ProfileDetailsChangeResult>();
    await mount(() => reply.promise);
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Earlier");
    await press("Save");
    await press("Cancel");
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Later");
    await act(async () => reply.resolve({ state: "changed", account: account({ timekeeper: "Earlier" }) }));
    assert.equal(dialog()?.querySelector("input")?.value, "Later");
    assert.match(text(), /Timekeeper nameEarlier/u);
  });

  it("closes the dialog once a retried value is saved", async () => {
    let result: ProfileDetailsChangeResult = { state: "refused", code: "PROFILE_INITIALS_REFUSED" };
    await mount(async () => result);
    await click("Edit timekeeper initials");
    await typeInto("Timekeeper initials", "!!");
    await press("Save");
    await settle();
    result = { state: "changed", account: account({ timekeeperInitials: "AB" }) };
    await typeInto("Timekeeper initials", "AB");
    await press("Save");
    await settle();
    assert.equal(dialog() === null, true);
    assert.match(text(), /Timekeeper initialsAB/u);
  });

  it("reads a lost reply back and shows the saved timekeeper name with no message", async () => {
    const reads: string[] = [];
    await mount(async () => { throw new Error("offline"); }, async () => {
      reads.push("read");
      return account({ timekeeper: "Sam Rivera" });
    });
    await settle();
    reads.length = 0;
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Sam Rivera");
    await press("Save");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    assert.equal(reads.length, 1);
    assert.equal(dialog() === null, true);
    assert.match(text(), /Timekeeper nameSam Rivera/u);
    assert.doesNotMatch(text(), /not saved|not confirmed/u);
    assert.equal(saveProblem.report.mock.calls.length, 0);
  });

  it("cancels the stalled account read and recovers the lost details reply", async () => {
    let reads = 0, aborts = 0;
    await mount(async () => { throw new Error("offline"); }, async (signal?: AbortSignal) => {
      reads++;
      if (reads > 1) return account({ timekeeper: "Sam Rivera" });
      signal?.addEventListener("abort", () => { aborts++; }, { once: true });
      return new Promise(() => undefined);
    });
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Sam Rivera");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await press("Save");
      await act(async () => { await vi.advanceTimersByTimeAsync(3400); });
      assert.equal(aborts, 1);
      assert.match(text(), /Timekeeper nameSam Rivera/u);
      assert.equal(dialog() === null, true);
    } finally { vi.useRealTimers(); }
  });

  it.each(["Casey Morgan Park", "Jamie River"])("shows the readback name %s and reports one failure after a lost reply", async timekeeper => {
    await mount(async () => { throw new Error("offline"); }, async () => account({ timekeeper }));
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Sam Rivera");
    await press("Save");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2700)); });
    assert.ok(text().includes(`Timekeeper name${timekeeper}`));
    assert.deepEqual(saveProblem.report.mock.calls, [[{ key: "account-details-Timekeeper name", tone: "danger", title: "Timekeeper name not saved" }]]);
    assert.doesNotMatch(text(), new RegExp(ERROR_CATALOG.COMMAND_OUTCOME_UNCERTAIN.text.slice(0, 30), "u"));
  });

  for (const how of ["Cancel", "Escape"] as const) it(`${how} sends no write and returns focus to the pencil`, async () => {
    const sent: unknown[] = [];
    await mount(async request => { sent.push(request); return { state: "changed", account: account() }; });
    await click("Edit timekeeper name");
    await typeInto("Timekeeper name", "Someone Else");
    if (how === "Cancel") await press("Cancel"); else await escape();
    await settle();
    assert.deepEqual(sent, []);
    assert.equal(dialog() === null, true);
    assert.match(text(), /Timekeeper nameCasey Morgan Park/u);
    assert.equal(document.activeElement === pencil("Edit timekeeper name"), true);
  });

  it("takes a details read-back only from the profile and sign-in that made the change", () => {
    const owner = { profileId: "11111111-1111-4111-8111-111111111111", epoch: 3 };
    const active = (over: object) => ({ state: "active", duoState: "ready", ...owner, account: values, ...over }) as Parameters<typeof sameSessionAccount>[0];
    assert.deepEqual(sameSessionAccount(active({}), owner), values);
    assert.equal(sameSessionAccount(active({ profileId: "22222222-2222-4222-8222-222222222222" }), owner), undefined, "a replacement profile is no proof");
    assert.equal(sameSessionAccount(active({ epoch: 4 }), owner), undefined, "a later sign-in is no proof");
    assert.equal(sameSessionAccount({ state: "signed-out" }, owner), undefined);
  });
});
