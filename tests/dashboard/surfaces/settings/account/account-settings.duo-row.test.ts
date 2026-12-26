// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { AccountSettings, type AccountPage } from "../../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import type { DuoKeyChangeResult } from "../../../../../src/models/profiles/public-profile.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });

const values = { name: "Jordan Lee", initials: "JL", timekeeper: "Casey Morgan Park", timekeeperInitials: "CMP" };
const key = { id: "a".repeat(64), name: "Relay Work Key", shortId: "aB12cd34", addedAt: "2026-11-01T10:00:00.000Z" };
async function mount(over: Partial<AccountPage>, credentialsReady?: boolean) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const page: AccountPage = { values, onDuoSetup: async () => undefined,
    duoKeys: { read: async () => ({ revision: 1, keys: [key] }), change: async () => { throw new Error("unexpected Duo key change"); } },
    details: async () => ({ state: "changed", account: values }),
    ...over };
  const render = (access: "installed" | "sample" | "unavailable") => act(async () => root?.render(createElement(DashboardAccessContext, { value: access },
    createElement(ToastProvider, { children: createElement(AccountSettings, { page, saveProblem: { report() {}, clear() {} }, credentialsReady, ucpath: null, deleteAccount: null }) }))));
  await render("installed");
  return render;
}
const button = (name: string) => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const duoRow = () => [...document.querySelectorAll(".ds-field-label")].find(node => node.textContent === "Duo")?.closest(".ds-result-row");
const text = () => document.body.textContent ?? "";

async function confirmRemoval(name = "Relay Work Key"): Promise<void> {
  await act(async () => { button(`Remove ${name}`)?.click(); });
  await act(async () => { [...document.body.querySelectorAll("button")].find(item => item.textContent === "Remove")?.click(); });
}

describe("Settings > Account Security group", () => {
  it("keeps long timekeeper and Duo names available on hover", async () => {
    const timekeeper = "Sample ".repeat(12).trim();
    const name = "Sample".repeat(10);
    await mount({ values: { timekeeper }, duoKeys: {
      read: async () => ({ revision: 1, keys: [{ ...key, name }] }),
      change: async () => { throw new Error("unexpected Duo key change"); },
    } });
    for (const label of [timekeeper, name]) {
      assert.equal(host?.querySelector(`.truncate[data-hover-label="${label}"]`)?.textContent, label);
    }
  });

  it("shows an unnamed workspace with no Duo setup action while enrollment is unavailable", async () => {
    await mount({ values: {}, duoNotSetUp: true });
    const row = document.querySelector('[data-settings-path="security.duo"]');
    assert.ok(row);
    assert.equal(row.textContent, "DuoNot set up");
    assert.equal(row.getAttribute("tabindex"), "-1");
    assert.equal(host?.querySelector("h2")?.textContent, "University access");
    assert.equal(row.closest("section")?.querySelector("h2")?.textContent, "University access");
    assert.equal(host?.querySelector('[aria-label="Personal details"]') === null, true);
    assert.equal(button("Edit name") === null, true);
    assert.equal(button("Edit initials") === null, true);
    assert.ok(row instanceof HTMLElement);
    row.focus();
    assert.equal(document.activeElement === row, true);
    assert.equal(button("Set up") === null, true);
    assert.equal(button("Set up again") === null, true);
    assert.ok(button("Edit timekeeper initials"));
  });

  it.each([
    { fields: "saved", saved: true, line: undefined },
    { fields: "missing", saved: false, line: "UCSD username and password required" },
  ])("shows Not set up beside Set up Duo with $fields UCSD fields", async ({ saved, line }) => {
    await mount({ duoNotSetUp: true, onDuoSetup: async () => "Setup is busy. Try later." }, saved);
    const row = duoRow();
    assert.ok(row);
    assert.equal(row.querySelector(".ds-field-description")?.textContent, line);
    assert.equal(row.querySelector(".ds-result-row-value")?.textContent, "Not set upSet up Duo");
    assert.deepEqual([...row.querySelectorAll("a, button")].map(control => control.textContent), ["Set up Duo"]);
    assert.equal(row.querySelector("button")?.disabled, !saved);
    await act(async () => row.querySelector("button")?.click());
    assert.equal(row.querySelector('[role="alert"]')?.textContent, saved ? "Setup is busy" : undefined);
  });

  it("shows why Duo setup did not open in place of Not set up", async () => {
    const reason = "Duo setup is still open for this profile. Finish or cancel it.";
    await mount({ duoNotSetUp: true, onDuoSetup: async () => reason }, true);
    await act(async () => duoRow()?.querySelector("button")?.click());
    assert.equal(duoRow()?.querySelector('[role="alert"]')?.textContent, "Duo setup is still open for this profile");
    assert.equal(duoRow()?.querySelector(".ds-result-row-value")?.textContent, "Duo setup is still open for this profileSet up Duo");
  });

  it("holds first Duo setup in sample or unavailable access and ignores an earlier Begin", async () => {
    const pending = Promise.withResolvers<void>();
    const begin = vi.fn(async (present?: () => boolean) => {
      await pending.promise;
      if (present?.()) return "Stale setup result";
      return undefined;
    });
    const render = await mount({ duoNotSetUp: true, onDuoSetup: begin }, true);
    const start = () => host?.querySelector<HTMLButtonElement>('[data-settings-path="security.duo"] button');
    await act(async () => start()?.click());
    assert.equal(begin.mock.calls.length, 1);
    assert.equal(start()?.disabled, true);
    for (const access of ["sample", "unavailable"] as const) {
      await render(access);
      assert.equal(start()?.textContent, "Set up Duo");
      assert.equal(start()?.disabled, true);
      await act(async () => start()?.click());
    }
    await render("installed");
    await act(async () => pending.resolve());
    assert.equal(begin.mock.calls.length, 1);
    assert.doesNotMatch(text(), /Stale setup result/u);
  });

  it("reads Set up beside the Set up again icon", async () => {
    await mount({});
    assert.equal(duoRow()?.textContent, "DuoSet up");
    assert.equal(button("Set up again")?.textContent, "");
    assert.equal(button("Set up again")?.getAttribute("data-hover-label"), "Set up again");
  });

  it("runs the served re-enrolment from Set up again", async () => {
    const calls: string[] = [];
    await mount({ onDuoSetup: async () => { calls.push("setup"); return undefined; } });
    await act(async () => { button("Set up again")?.click(); });
    assert.deepEqual(calls, ["setup"]);
  });

  it("shows a refusal as a failure with the backend's reason and leaves the row as it was", async () => {
    await mount({ onDuoSetup: async () => "Duo setup is still open for this profile. Finish or cancel it." });
    await act(async () => { button("Set up again")?.click(); });
    assert.equal(host?.querySelector('[role="alert"]')?.textContent, "Duo setup is still open for this profile");
    assert.ok(!document.querySelector('[data-slot="toast"]'));
    assert.doesNotMatch(text(), /Finish or cancel it/u);
    assert.ok(button("Set up again"));
    assert.equal(duoRow()?.textContent, "DuoDuo setup is still open for this profile");
    assert.equal(duoRow()?.querySelector<HTMLElement>('.truncate[data-hover-label="Duo setup is still open for this profile"]')?.tabIndex, 0);
  });

  it("keeps the setup check and Retry in the Duo value until confirmed", async () => {
    const begin = vi.fn(async () => undefined);
    await mount({ checkingStart: true, onDuoSetup: begin });
    assert.equal(duoRow()?.textContent, "DuoCould not confirm setup");
    assert.equal(duoRow()?.querySelector('[role="note"]')?.getAttribute("aria-label"), "Could not confirm setup");
    assert.equal(button("Set up again")?.disabled, true);
    const retry = duoRow()?.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
    assert.ok(retry);
    assert.equal(retry.textContent, "");
    await act(async () => { retry.click(); });
    assert.equal(begin.mock.calls.length, 1);
  });

  it("offers no Set up again where no served re-enrolment exists", async () => {
    await mount({ onDuoSetup: undefined });
    assert.equal(button("Set up again") === null, true);
  });

  it("shows Not set up with no action for an empty key list that has no served setup", async () => {
    await mount({ onDuoSetup: undefined, duoKeys: { read: async () => ({ revision: 1, keys: [] }), change: async () => { throw new Error("unexpected Duo key change"); } } });
    assert.equal(duoRow()?.textContent, "DuoNot set up");
    assert.equal(button("Set up") === null, true);
    assert.equal(button("Set up again") === null, true);
  });

  it("shows a removal at once, then restores the key with a toast when it is refused", async () => {
    let settle: (result: DuoKeyChangeResult) => void = () => {};
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [key] }), change: () => new Promise(resolve => { settle = resolve; }) } });
    await confirmRemoval();
    assert.equal(document.querySelector('[role="dialog"], [role="alertdialog"]') === null, true);
    assert.equal(button("Remove Relay Work Key") === null, true);
    await act(async () => { settle({ state: "refused", code: "DUO_CREDENTIAL_UNAVAILABLE" }); });
    assert.ok(button("Remove Relay Work Key"));
    assert.match(text(), /Security key not removed/u);
  });

  it("keeps an unclear key change on the page instead of a toast", async () => {
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [key] }), change: async () => ({ state: "refused", code: "DUO_CREDENTIAL_UNCERTAIN" }) } });
    await confirmRemoval();
    assert.match(text(), /Duo change not confirmed; leave this profile as is/u);
    assert.equal(document.querySelector('[data-slot="toast"]') === null, true);
  });

  it("keeps the row of an unproven change to one key while a change to another key is proven", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const other = { ...key, id: "b".repeat(64), name: "Spare Key" };
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [key, other] }), change: async change => {
      if (change.keyId === key.id) throw new Error("reply lost");
      return { state: "changed", snapshot: { revision: 2, keys: [key] } };
    } } });
    try {
      await confirmRemoval();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      assert.match(text(), /Duo change not confirmed; leave this profile as is/u);
      assert.equal(document.querySelector('[data-slot="toast"]') === null, true);
      await confirmRemoval("Spare Key");
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      assert.match(text(), /Security key removed/u);
      assert.match(text(), /Duo change not confirmed; leave this profile as is/u);
    } finally { vi.useRealTimers(); }
  });

  it("sends a second change after the first, expecting the revision the first left", async () => {
    const other = { ...key, id: "b".repeat(64), name: "Spare Key" };
    const sent: number[] = [];
    let settle: (result: DuoKeyChangeResult) => void = () => {};
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [key, other] }), change: change => { sent.push(change.expectedRevision); return new Promise(resolve => { settle = resolve; }); } } });
    await confirmRemoval();
    await confirmRemoval("Spare Key");
    assert.deepEqual(sent, [1]);
    await act(async () => { settle({ state: "changed", snapshot: { revision: 2, keys: [other] } }); });
    assert.deepEqual(sent, [1, 2]);
    assert.equal(button("Remove Spare Key") === null, true);
    await act(async () => { settle({ state: "changed", snapshot: { revision: 3, keys: [] } }); });
    assert.match(text(), /Security key removed/u);
    assert.ok(button("Set up"));
  });

  it("offers icon-only key actions and names only known facts", async () => {
    await mount({});
    for (const label of ["Rename Relay Work Key", "Remove Relay Work Key"]) {
      const action = document.querySelector(`button[aria-label="${label}"]`);
      assert.ok(action);
      assert.equal(action.textContent, "");
      assert.equal(action.getAttribute("data-hover-label"), label);
    }
    assert.match(document.body.textContent ?? "", /Added /u);
    assert.doesNotMatch(document.body.textContent ?? "", /Last used|Duo name unrecorded/u);
  });

  it("adds the last use once it is known, also for a key with no Duo name", async () => {
    const { name: _name, ...unnamed } = key;
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [{ ...unnamed, lastUsedAt: "2026-11-02T10:00:00.000Z" }] }), change: async () => { throw new Error("unexpected Duo key change"); } } });
    assert.match(document.body.textContent ?? "", /Key aB12cd34Added [^·]+ · Last used /u);
    assert.doesNotMatch(document.body.textContent ?? "", /Duo name unrecorded/u);
  });

  it("omits local login details while keeping workflow configuration", async () => {
    await mount({});
    assert.doesNotMatch(document.body.textContent ?? "", /Last signed in|Relay username|Relay password|How you sign in/u);
    assert.match(document.body.textContent ?? "", /Timekeeper initials/u);
    assert.equal(document.querySelector('[aria-label="Edit username"]') === null, true);
  });

  it("cancels the stalled key read and recovers the lost removal reply", async () => {
    let reads = 0, aborts = 0;
    await mount({ duoKeys: { change: async () => { throw new Error("reply lost"); }, read: async (signal?: AbortSignal) => {
      reads++;
      if (reads === 1) return { revision: 1, keys: [key] };
      if (reads > 2) return { revision: 2, keys: [] };
      signal?.addEventListener("abort", () => { aborts++; }, { once: true });
      return new Promise(() => undefined);
    } } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await confirmRemoval();
      await act(async () => { await vi.advanceTimersByTimeAsync(3400); });
      assert.equal(aborts, 1);
      assert.equal(button("Remove Relay Work Key") === null, true);
      assert.ok(button("Set up"));
      assert.doesNotMatch(text(), /Duo key change could not be confirmed/u);
    } finally { vi.useRealTimers(); }
  });

  it("names the key in confirmation and offers setup after the last key is removed", async () => {
    const change = vi.fn(async () => ({ state: "changed" as const, snapshot: { revision: 2, keys: [] } }));
    await mount({ duoKeys: { read: async () => ({ revision: 1, keys: [key] }), change } });
    assert.match(document.body.textContent ?? "", /Relay Work Key/u);
    const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove Relay Work Key"]');
    assert.ok(remove);
    await act(async () => { remove.click(); });
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /Relay Work Key/u);
    assert.match(dialog.textContent ?? "", /stays registered in Duo/u);
    assert.equal(change.mock.calls.length, 0);

    const confirm = [...dialog.querySelectorAll("button")].find(item => item.textContent === "Remove");
    assert.ok(confirm);
    await act(async () => { confirm.click(); });
    assert.equal(change.mock.calls.length, 1);
    assert.equal(duoRow()?.textContent, "DuoNot set up");
    assert.ok(button("Set up"));
    assert.doesNotMatch(text(), /Relay Work Key/u);
  });
});
