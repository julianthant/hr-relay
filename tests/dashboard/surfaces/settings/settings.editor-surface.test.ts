// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { syntheticSettingsAuthority } from "../../../support/helpers/dashboard/settings-harness.js";
import { DOCUMENT, authorities, button, mountSettingsPage, overlayButton, root, settingsClient } from "./settings.editor-harness.js";

it.each([
  ["ucpathPassword", "ucpathUserId", "refused"],
  ["ucpathUserId", "ucpathPassword", "refused"],
  ["ucpathPassword", "ucpathUserId", "conflict"],
  ["ucpathUserId", "ucpathPassword", "conflict"],
] as const)("sends only the active Account field when saving %s then %s after %s", async (first, second, failure) => {
  const authority = await syntheticSettingsAuthority();
  authorities.push(authority);
  const initial = authority.credentials.read().revision;
  const labels = { ucpathUserId: "UCSD username", ucpathPassword: "UCSD password" };
  const values = { ucpathUserId: "synthetic-operator", ucpathPassword: "synthetic-pencil-secret" };
  const entries: unknown[] = [];
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:43210", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) {
      reads += 1;
      return Response.json(authority.read());
    }
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
      entries.push(request.payload.entries);
      if (entries.length > 2) return Response.json(authority.execute(request));
      return failure === "conflict"
        ? Response.json({ state: "conflict", commandId: request.commandId, currentVersion: initial, message: "Revision changed." }, { status: 409 })
        : Response.json({ state: "rejected", commandId: request.commandId, code: "not-editable", message: "This setting cannot be changed." }, { status: 422 });
    }
    throw new Error("unexpected-settings-editor-request");
  } });
  const page = await mountSettingsPage(client, "account", { accountPage: {
    values: {}, details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" }),
  } });
  const open = async (name: keyof typeof labels) => {
    const pencil = page.querySelector<HTMLButtonElement>(`button[aria-label="Edit ${labels[name]}"]`);
    assert.ok(pencil);
    await vi.waitFor(() => assert.equal(pencil.disabled, false));
    await act(async () => pencil.click());
    const input = document.body.querySelector<HTMLInputElement>(`[role="dialog"] input[name="${name}"]`);
    assert.ok(input);
    return input;
  };
  for (const name of [first, second]) {
    const input = await open(name);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, values[name]);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => overlayButton("Save").click());
  }
  const firstPatch = { [first]: { set: values[first] } };
  const secondPatch = { [second]: { set: values[second] } };
  assert.deepEqual(entries, [firstPatch, secondPatch]);
  assert.equal(authority.credentials.read().revision, initial);
  assert.doesNotMatch(page.textContent ?? "", /synthetic-operator|synthetic-pencil-secret/u);

  for (const name of [second, first]) {
    const input = await open(name);
    assert.equal(input.value === values[name], true, "the failed field remains available for explicit retry");
    const before = reads;
    await act(async () => overlayButton("Save").click());
    await vi.waitFor(() => {
      assert.ok([...page.querySelectorAll('[role="status"]')].some(status => status.textContent === "Saved"));
    });
    assert.ok(reads > before);
    assert.equal(authority.credentials.read().entries[name]?.value === values[name], true);
  }
  assert.deepEqual(entries, [firstPatch, secondPatch, secondPatch, firstPatch]);
  assert.equal(authority.credentials.read().revision, initial + 2);
  assert.doesNotMatch(document.body.textContent ?? "", /synthetic-pencil-secret/u);
});

describe("editable Settings surface", () => {
  it("shows the served profile name and per-word initials without editable or removal controls", async () => {
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
      if (String(url).endsWith("/settings/editable")) return Response.json(DOCUMENT);
      throw new Error("unexpected-read-only-settings-request");
    } });
    const host = await mountSettingsPage(client, "credentials", { profileName: "Synthetic Middle Operator" });
    assert.match(host.textContent ?? "", /Timekeeper nameSynthetic Middle Operator/u);
    assert.match(host.textContent ?? "", /Timekeeper initialsSMO/u);
    assert.doesNotMatch(host.textContent ?? "", /Historical Activity pseudonym/u);
    assert.equal(host.querySelector('input[name="timekeeperName"]') === null, true);
    assert.equal(host.querySelector('input[name="activityPersonPseudonym"]') === null, true);
    assert.equal(host.querySelector('button[aria-label="Remove Timekeeper name"]') === null, true);
    assert.equal(host.querySelector('button[aria-label="Remove Timekeeper initials"]') === null, true);
    assert.equal(host.querySelectorAll("input").length, 3, "navigation search and the two UCPath credentials remain editable");
  });

  it("guards a credentials draft, then settles a lost write by reading it back", async () => {
    let guard: ((proceed: () => void) => void) | undefined;
    let exited = 0;
    const applied: unknown[] = [];
    const transport = await settingsClient(applied, "lost");
    const initialRevision = transport.authority.credentials.read().revision;
    const host = await mountSettingsPage(transport.client, "credentials", { onExitGuardChange: next => { guard = next; } });
    const input = host.querySelector<HTMLInputElement>('input[name="ucpathUserId"]');
    assert.ok(input);
    await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter === undefined) throw new Error("input setter unavailable");
      Reflect.apply(setter, input, ["synthetic-local"]); input.dispatchEvent(new Event("input", { bubbles: true })); });
    assert.ok(guard);
    await act(async () => guard?.(() => { exited += 1; }));
    assert.equal(exited, 0);
    assert.match(document.body.textContent ?? "", /Discard changes\?/u);
    await act(async () => overlayButton("Keep editing").click());
    assert.equal(input.value, "synthetic-local");
    await vi.waitFor(async () => {
      await act(async () => undefined);
      assert.equal(applied.length, 1);
      assert.equal(transport.authority.credentials.read().revision, initialRevision + 1);
      assert.equal(input.disabled, false);
      assert.equal(input.value, "synthetic-local", "the served username replaces the draft");
    }, { timeout: 8000, interval: 100 });
    assert.equal(applied.length, 1, "read-back does not resend the write");
    assert.doesNotMatch(host.textContent ?? "", /unconfirmed|Retry exact attempt|outcome is uncertain/u);
    await act(async () => guard?.(() => { exited += 1; }));
    assert.equal(exited, 1, "nothing is left to guard once the save settles");
    assert.doesNotMatch(host.textContent ?? "", /Provider keys|Add key/u);
  });

  it("asks before a sidebar switch with an unsaved draft, and both answers work", async () => {
    const opened: string[] = [];
    const transport = await settingsClient([]);
    const host = await mountSettingsPage(transport.client, "credentials", { onSection: next => { opened.push(next); } });
    const link = () => [...host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Settings sections"] a')].find(candidate => candidate.getAttribute("href") === "?settings=general")!;
    const input = host.querySelector<HTMLInputElement>('input[name="ucpathUserId"]');
    assert.ok(input);
    await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter === undefined) throw new Error("input setter unavailable");
      Reflect.apply(setter, input, ["synthetic-local"]); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => link().click());
    assert.deepEqual(opened, []);
    assert.match(document.body.textContent ?? "", /Discard changes\?/u);
    await act(async () => overlayButton("Keep editing").click());
    assert.deepEqual(opened, []);
    assert.equal(input.value, "synthetic-local");
    await act(async () => link().click());
    await act(async () => overlayButton("Discard changes").click());
    assert.deepEqual(opened, ["general"]);
  });

  it("keeps the Fix banner pinned and the target row highlighted until the operator touches it", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => { callback(0); }, 0));
    Element.prototype.scrollIntoView = () => undefined;
    Element.prototype.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    const transport = await settingsClient([]);
    const host = await mountSettingsPage(transport.client, "credentials", { backToRun: true, searchTarget: "profile.displayName" });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    assert.match(host.querySelector(".settings-notices")?.textContent ?? "", /: change the highlighted setting$/u);
    const row = host.querySelector('[data-settings-path="profile.displayName"]');
    assert.equal(row?.getAttribute("data-held"), "true");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1600)); });
    assert.equal(row?.getAttribute("data-held"), "true", "the cue does not fade on a timer");
    await act(async () => { row?.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    assert.equal(row?.hasAttribute("data-held"), false);
  });

  it("autosaves one atomic leaf-operation draft when the exit dialog takes focus", async () => {
    const applied: unknown[] = [];
    let closeCount = 0;
    let exitGuard: ((proceed: () => void) => void) | undefined;
    const transport = await settingsClient(applied, "held");
    const host = await mountSettingsPage(transport.client, "performance", { onExitGuardChange: guard => { exitGuard = guard; } });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-28T18:00:00.000Z"));

    const navigation = host.querySelector('[data-settings-path="timeouts.navigationMs"] input');
    assert.ok(navigation instanceof HTMLInputElement);
    assert.equal(navigation.disabled, false);
    await act(async () => { navigation.focus(); });
    assert.equal(document.activeElement === navigation, true, "the editable control accepts keyboard focus");
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (descriptor?.set === undefined) throw new Error("HTML input value setter is unavailable");
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
      Reflect.apply(descriptor.set, navigation, ["111"]);
      navigation.dispatchEvent(new Event("input", { bubbles: true }));
      navigation.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal([...host.querySelectorAll<HTMLButtonElement>("button")].some(button => button.textContent === "Undo"), false, "the retained draft has no visible undo button");
    if (exitGuard === undefined) throw new Error("Settings exit guard was not registered");
    await act(async () => { exitGuard?.(() => { closeCount += 1; }); });
    assert.equal(closeCount, 0, "a dirty page cannot navigate away without a choice");
    assert.match(document.body.textContent ?? "", /Discard changes\?/u);
    assert.equal(applied.length, 1, "leaving the edited input flushes its valid draft");
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    assert.equal(beforeUnload.defaultPrevented, true, "a dirty draft protects against browser unload");
    await act(async () => { overlayButton("Keep editing").click(); });
    assert.equal(closeCount, 0);
    await act(async () => { transport.release(); });
    assert.equal(transport.authority.read().revision, 2);
    assert.equal(transport.authority.read().sections.flatMap(section => section.leaves).find(leaf => leaf.path === "timeouts.navigationMs")?.settingsValue, 111000);
    assert.throws(() => button("Save changes"));
    const form = host.querySelector("form");
    if (!(form instanceof HTMLFormElement)) throw new Error("editable Settings did not render an atomic form");
    await act(async () => { await vi.advanceTimersByTimeAsync(701); });
    assert.equal(applied.length, 1);
    const command = applied[0] as { target: { expectedRevision: number }; payload: { patch: unknown } };
    assert.equal(command.target.expectedRevision, 1);
    assert.deepEqual(command.payload.patch, {
      "timeouts.navigationMs": { set: 111000 },
    });
    assert.equal((applied[0] as { requestedAt: string }).requestedAt, "2026-08-28T18:00:00.000Z");
  });

  it("refuses a cleared zero-allowed OCR field instead of converting it to zero", async () => {
    const applied: unknown[] = [];
    let closeCount = 0;
    let exitGuard: ((proceed: () => void) => void) | undefined;
    const transport = await settingsClient(applied);
    const host = await mountSettingsPage(transport.client, "performance", { onExitGuardChange: guard => { exitGuard = guard; } });
    vi.useFakeTimers();
    const ocrDisclosure = [...(host?.querySelectorAll(".settings-performance-disclosure button") ?? [])].find(candidate => candidate.textContent?.includes("OCR processing"));
    if (!(ocrDisclosure instanceof HTMLButtonElement)) throw new Error("missing OCR processing disclosure");
    await act(async () => { ocrDisclosure.click(); });
    const pageConcurrency = host.querySelector('[data-settings-path="ocr.pageConcurrency"] input');
    if (!(pageConcurrency instanceof HTMLInputElement)) throw new Error("missing OCR page concurrency input");
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (descriptor?.set === undefined) throw new Error("HTML input value setter is unavailable");
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
      Reflect.apply(descriptor.set, pageConcurrency, [""]);
      pageConcurrency.dispatchEvent(new Event("input", { bubbles: true }));
      pageConcurrency.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.match(host.textContent ?? "", /Enter a whole number of at least 0\./u);
    await act(async () => { await vi.advanceTimersByTimeAsync(701); });
    assert.equal(applied.length, 0);
    if (exitGuard === undefined) throw new Error("Settings exit guard was not registered");
    await act(async () => { exitGuard?.(() => { closeCount += 1; }); });
    await act(async () => { overlayButton("Discard changes").click(); });
    assert.equal(closeCount, 1, "explicit discard is the only dirty-draft exit");
  });

  it("uses the shared segmented job-end date picker and keeps incomplete edits unsent", async () => {
    const applied: unknown[] = [];
    const transport = await settingsClient(applied);
    const host = await mountSettingsPage(transport.client, "general");
    vi.useFakeTimers();
    const datePath = `annualDates.FY${String(DOCUMENT.currentFiscalYear)}.jobEndDate`;
    assert.equal(host.querySelector('[data-settings-path="display.viewport"]') === null, true);
    assert.equal(host.querySelector('[data-settings-path="browser.headless"]') === null, true, "the browser window choice lives only in the run options");
    assert.equal(host.querySelectorAll('input[name="display.screenWidth"], input[name="display.screenHeight"]').length, 0);
    const date = host.querySelector(`[data-settings-path="${datePath}"] .ds-date-picker`);
    assert.ok(date);
    assert.equal(date.querySelectorAll('.ds-date-text-input').length, 0);
    const segments = date.querySelectorAll<HTMLElement>('[role="spinbutton"]');
    assert.equal(segments.length, 3);
    const month = segments[0]; assert.ok(month);
    await act(async () => { month.focus(); month.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true })); month.dispatchEvent(new KeyboardEvent("keyup", { key: "Backspace", bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(701); });
    assert.equal(applied.length, 0, "incomplete date edits cannot produce a settings command");
    assert.ok(date.querySelector('button[aria-label="Choose job end date"]'));
  });

  it("shows only the saved UCPath username even with a legacy Relay username, with no password in the page", async () => {
    const transport = await settingsClient([], "lost");
    assert.equal(transport.authority.protectedApply({ ucpathUserId: { set: "ucpath.person@ucsd.edu" }, ucpathPassword: { set: "saved-ucpath-secret" } }).state, "applied");
    const client = transport.client;
    const values = { name: "Synthetic Operator", initials: "SO", timekeeper: "Synthetic Operator", timekeeperInitials: "SO" };
    const page = (username?: string) => ({ values: { ...values, ...(username === undefined ? {} : { username }) }, details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" }) as never });
    let host = await mountSettingsPage(client, "account", { accountPage: page("relay.person@ucsd.edu") });
    assert.doesNotMatch(host.textContent ?? "", /UCSD usernamerelay\.person@ucsd\.edu/u);
    assert.match(host.textContent ?? "", /UCSD usernameucpath\.person@ucsd\.edu/u);
    assert.doesNotMatch(document.body.innerHTML, /saved-ucpath-secret/u);
    act(() => root?.unmount()); host.remove();
    host = await mountSettingsPage(client, "account", { accountPage: page() });
    assert.doesNotMatch(host.textContent ?? "", /UCSD usernameShown after your next sign-in/u);
    assert.match(host.textContent ?? "", /UCSD usernameucpath\.person@ucsd\.edu/u);
    assert.doesNotMatch(document.body.innerHTML, /saved-ucpath-secret/u);
  });

  it("holds a UCPath pencil-dialog draft through the timer, blur, Escape and Cancel and writes only on Save", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const applied: unknown[] = [];
    const transport = await settingsClient(applied);
    const host = await mountSettingsPage(transport.client, "account", { accountPage:
      { values: { name: "Synthetic Operator", initials: "SO", timekeeper: "Synthetic Operator", timekeeperInitials: "SO" },
        details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" }) } });
    const open = async (): Promise<HTMLInputElement> => {
      const pencil = host?.querySelector<HTMLButtonElement>('button[aria-label="Edit UCSD username"]');
      assert.ok(pencil);
      await act(async () => pencil.click());
      const field = document.body.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
      assert.ok(field);
      return field;
    };
    const type = async (field: HTMLInputElement, value: string): Promise<void> => {
      await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (setter === undefined) throw new Error("input setter unavailable");
        Reflect.apply(setter, field, [value]); field.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const wait = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); };
    let field = await open();
    await type(field, "held-operator"); await wait();
    assert.equal(applied.length, 0, "the autosave timer does not write the dialog draft");
    await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); await wait();
    assert.equal(applied.length, 0, "blur does not write the dialog draft");
    await act(async () => { document.body.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }); await wait();
    assert.equal(document.body.querySelector('[role="dialog"]') === null, true);
    assert.equal(applied.length, 0, "Escape discards without a write");
    field = await open();
    assert.equal(field.value, "", "the discarded draft is gone");
    await type(field, "cancelled-operator");
    await act(async () => overlayButton("Cancel").click()); await wait();
    assert.equal(applied.length, 0, "Cancel discards without a write");
    field = await open();
    await type(field, "saved-operator");
    await act(async () => overlayButton("Save").click());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    assert.equal(applied.length, 1, "Save writes exactly once");
  });
});

it("shows a spinner on the credential row whose entry is being saved, and no other row", async () => {
  const applied: unknown[] = [];
  const transport = await settingsClient(applied, "held");
  const host = await mountSettingsPage(transport.client, "credentials");
  const input = host.querySelector<HTMLInputElement>('input[name="ucpathUserId"]');
  assert.ok(input);
  await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter === undefined) throw new Error("input setter unavailable");
    Reflect.apply(setter, input, ["spinner-username"]); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { host?.querySelector("form")?.requestSubmit(); });
  await vi.waitFor(() => { assert.equal(applied.length, 1); });
  assert.equal(host.querySelector('[data-settings-path="protected.ucpathUserId"] [aria-label="Saving"]') === null, false);
  assert.equal(host.querySelectorAll('[aria-label="Saving"]').length, 1, "the password row shows no spinner");
  await act(async () => { transport.release(); });
});

it("shows a spinner only on the row whose own command is held", async () => {
  const applied: unknown[] = [];
  const transport = await settingsClient(applied, "held");
  const host = await mountSettingsPage(transport.client, "general");
  const toggle = host.querySelector<HTMLInputElement>('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(toggle);
  const row = toggle.closest("[data-settings-path]");
  assert.ok(row);
  await act(async () => toggle.click());
  await vi.waitFor(() => { assert.equal(applied.length, 1); });
  assert.equal(row.querySelectorAll('[aria-label="Saving"]').length, 1);
  assert.equal(host.querySelectorAll('[aria-label="Saving"]').length, 1, "no other row shows a spinner");
  await act(async () => { transport.release(); });
  await vi.waitFor(() => { assert.equal(host?.querySelectorAll('[aria-label="Saving"]').length, 0); });
});

it("keeps an unanswered password save visible through unknown credentials and an ordinary row until Retry reads credentials", async () => {
  const { authority, rows } = await settingsClient([]);
  let writes = 0;
  let available = true;
  const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: async url => {
    if (url.endsWith("/commands")) {
      writes++;
      available = false;
      throw new TypeError("lost");
    }
    const doc = authority.read();
    return Response.json(available ? doc : { ...doc, protectedSettings: { state: "unknown", rows: doc.protectedSettings.rows, reason: "credential-store-unavailable" } });
  } });
  const page = await mountSettingsPage(client, "account", { accountPage: {
    values: {}, details: async () => { throw new Error("unexpected"); },
  } });
  const field = () => document.querySelector<HTMLInputElement>('input[name="ucpathPassword"]');
  await act(async () => button("Edit UCSD password").click());
  const input = field();
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic-pencil-secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => overlayButton("Save").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  const notice = () => page.querySelector(".settings-save-problem")?.textContent;
  assert.equal(notice(), "Could not confirm the save");
  assert.match(page.querySelector('[data-settings-path="protected.ucpathPassword"]')?.textContent ?? "", /Unavailable/u);
  authority.apply({ "actor.label": { set: "Another label" } });
  await act(async () => { rows.apply([{ model: "settings", key: "editable", value: { state: "available", value: authority.read() } }]); });
  assert.equal(notice(), "Could not confirm the save");
  available = true;
  await act(async () => button("Retry").click());
  assert.equal(notice(), undefined);
  await act(async () => button("Edit UCSD password").click());
  assert.equal(field()?.value, "");
  assert.equal(writes, 1);
});
