// @vitest-environment jsdom
import { syntheticSettingsAuthority } from "../../../support/helpers/dashboard/settings-harness.js";
import assert from "node:assert/strict";
import { act, createElement, useRef } from "react";
import { it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { useEditableSettings } from "../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import { ProtectedPencilRow } from "../../../../src/dashboard/surfaces/settings/providers/protected-pencil-row.js";
import { FirstScreenRevealedContext } from "../../../../src/dashboard/app/startup/first-screen.js";
import { useSettingsSearchArrival } from "../../../../src/dashboard/surfaces/settings/navigation/settings-search-target-model.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { settingsStoryServer } from "../../../support/fixtures/dashboard/settings-story-fixtures.js";
import { SettingsPage, SettingsRefreshMark } from "../../../../src/dashboard/surfaces/settings/settings.js";
import { DOCUMENT, authorities, host, mountReopenable, mountSettingsPage, mountSurface, overlayButton } from "./settings.editor-harness.js";

it("publishes a failed refresh while retaining the verified document and unsaved draft", async () => {
  let fail = false;
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  const client = { editableSettings: () => fail ? Promise.reject(new Error("synthetic read failure")) : Promise.resolve(DOCUMENT),
  } as unknown as DashboardClient;
  function Surface() { controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) }); return null; }
  await mountSurface(client, Surface);
  assert.ok(controller);
  const current = () => { if (controller === undefined) throw new Error("missing editor"); return controller; };
  const leaf = current().leaves.find(candidate => candidate.input === "text");
  assert.ok(leaf);
  await act(async () => current().update(leaf.path, "synthetic retained draft"));
  const retained = structuredClone(current().draft);
  fail = true;
  await act(async () => current().reload());
  assert.equal(current().editor.state, "loaded");
  assert.match(current().readProblem ?? "", /Settings could not refresh\. Your drafts are kept\./u);
  assert.deepEqual(current().draft, retained);
  assert.equal(current().dirtyCount, 1);
});

it("keeps the real Settings fields enabled over a held re-read and keeps an edit when a distinct response lands", async () => {
  const authority = await syntheticSettingsAuthority(); authorities.push(authority);
  const first = authority.read();
  authority.apply({ "actor.label": { set: "Distinct served label" } });
  const distinct = authority.read();
  let calls = 0;
  let land: (() => void) | undefined;
  const client = { editableSettings: () => ++calls === 1 ? Promise.resolve(first) : new Promise(resolve => { land = () => resolve(distinct); }),
  } as unknown as DashboardClient;
  const render = mountReopenable(client);
  await render(true); await render(false); await render(true);
  await vi.waitFor(() => { assert.equal(calls, 2); });
  assert.ok(host);
  const rows = [...host.querySelectorAll("[data-settings-path]")];
  assert.ok(rows.length > 0);
  const disabled = rows.flatMap(row => [...row.querySelectorAll<HTMLElement>("input, button, select, [role='switch'], [role='spinbutton']")].filter(control => control.matches(":disabled, [aria-disabled='true']"))).length;
  assert.equal(disabled, 0, "no served field is disabled while the re-read is held");
  const date = host.querySelector<HTMLElement>('[data-settings-path$=".jobEndDate"] [role="spinbutton"]');
  assert.ok(date);
  const toggle = host.querySelector<HTMLInputElement>('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(toggle);
  const before = toggle.checked;
  await act(async () => toggle.click());
  assert.notEqual(toggle.checked, before, "the edit shows at once");
  await act(async () => { land?.(); });
  assert.notEqual(host.querySelector<HTMLInputElement>('[data-settings-path="preferences.preventSleepWhileRunning"] input')?.checked, before, "the edit stays visible after the distinct response lands");
});

it("keeps an explicit username Save visible and unsent until the held re-read lands", async () => {
  const authority = await syntheticSettingsAuthority(); authorities.push(authority);
  const doc = authority.read();
  let calls = 0;
  const writes: unknown[] = [];
  const client = { editableSettings: () => ++calls === 1 ? Promise.resolve(doc) : new Promise(() => undefined),
    executeCommand: (request: unknown) => { writes.push(request); return Promise.reject(new Error("held")); } } as unknown as DashboardClient;
  function PencilProbe() {
    const editor = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) });
    return createElement(ProtectedPencilRow, { editor, name: "ucpathUserId", label: "UCSD username" });
  }
  const render = mountReopenable(client, () => createElement(PencilProbe));
  await render(true); await render(false); await render(true);
  await vi.waitFor(() => { assert.equal(calls, 2); });
  assert.ok(host);
  await act(async () => (host?.querySelector('button[aria-label="Edit UCSD username"]') as HTMLButtonElement | null)?.click());
  const input = document.body.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(input);
  await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter === undefined) throw new Error("input setter unavailable");
    Reflect.apply(setter, input, ["held-username"]); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => overlayButton("Save").click());
  assert.equal(writes.length, 0, "nothing is sent over a held read");
  assert.match(host.querySelector('[data-settings-path="protected.ucpathUserId"]')?.textContent ?? "", /held-username/u);
});

it("keeps a refused username off the closed row and unsent when the Password editor is opened and canceled", async () => {
  const authority = await syntheticSettingsAuthority(); authorities.push(authority);
  const served = authority.read();
  const stored = served.protectedSettings.state === "available" ? served.protectedSettings.entries.ucpathUserId?.value : undefined;
  assert.equal(typeof stored, "string");
  const writes: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:43210", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) return new Response(JSON.stringify(served), { status: 200 });
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      const request = JSON.parse(init.body) as { commandId: string };
      writes.push(request);
      return new Response(JSON.stringify({ state: "rejected", commandId: request.commandId, code: "not-editable", message: "This setting cannot be changed." }), { status: 422 });
    }
    throw new Error("unexpected-settings-editor-request");
  } });
  function TwoRows() {
    const editor = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) });
    return createElement("div", null,
      createElement(ProtectedPencilRow, { editor, name: "ucpathUserId", label: "UCSD username" }),
      createElement(ProtectedPencilRow, { editor, name: "ucpathPassword", label: "UCSD password" }));
  }
  const render = mountReopenable(client, () => createElement(TwoRows));
  await render(true);
  const row = () => host?.querySelector('[data-settings-path="protected.ucpathUserId"]')?.textContent ?? "";
  const pencil = (label: string) => host?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  await vi.waitFor(() => { assert.ok(pencil("Edit UCSD username")); });
  await act(async () => pencil("Edit UCSD username")?.click());
  const input = document.body.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(input);
  await act(async () => { // eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply calls the native value setter with the input as receiver.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter === undefined) throw new Error("input setter unavailable");
    Reflect.apply(setter, input, ["refused-username"]); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => overlayButton("Save").click());
  await vi.waitFor(() => { assert.equal(writes.length, 1); });
  await vi.waitFor(() => { assert.match(row(), new RegExp(String(stored))); });
  await act(async () => pencil("Edit UCSD password")?.click());
  await act(async () => overlayButton("Cancel").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 2000)); });
  assert.equal(writes.length, 1, "canceling Password sends no command");
  assert.doesNotMatch(row(), /refused-username/u);
  assert.match(row(), new RegExp(String(stored)));
});

for (const section of ["general", "performance"]) for (const mode of ["failed", "hung"]) {
  it(`renders the one failed-read notice with Retry in the ${section} part after a ${mode} initial read`, async () => {
    vi.useFakeTimers();
    const client = { editableSettings: () => mode === "hung" ? new Promise(() => {}) : Promise.reject(new Error("private fixture error")),
    } as unknown as DashboardClient;
    const dom = await mountSettingsPage(client, section);
    if (mode === "hung") await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    const failure = [...dom.querySelectorAll('[role="alert"]')].find(alert => alert.textContent?.includes("Could not load settings"));
    assert.ok(failure);
    assert.ok([...failure.querySelectorAll("button")].some(button => button.textContent === "Retry"));
    assert.doesNotMatch(failure.textContent ?? "", /private fixture error/);
  });
}

it("marks a reload of the kept document with a named spinner after the wait, and drops it when the read lands", async () => {
  let reads = 0;
  let land!: () => void;
  const second = new Promise<void>(resolve => { land = resolve; });
  const client = { editableSettings: async () => { reads += 1; if (reads > 1) await second; return DOCUMENT; } } as unknown as DashboardClient;
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Surface() {
    controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) });
    return controller.refreshing && controller.editor.state === "loaded" ? createElement(SettingsRefreshMark) : null;
  }
  const host = await mountSurface(client, Surface);
  const spinner = () => host?.querySelector('[data-settings-stale] [role="status"][aria-label="Refreshing"]')?.parentElement ?? undefined;
  assert.ok(spinner() === undefined);
  await act(async () => { controller?.reload(); });
  assert.ok(spinner()?.classList.contains("invisible"), "a fast reload shows a named spinner, still hidden");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  assert.equal(spinner()?.classList.contains("invisible"), false, "a slow reload shows the spinner");
  assert.doesNotMatch(host.textContent ?? "", /Updating/u);
  await act(async () => { land(); await second; });
  assert.ok(spinner() === undefined);
});

function arrivalLayout() {
  const rect = new DOMRect(0, 0, 10, 10);
  const layout = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue(Object.assign([rect], { item: (index: number) => index === 0 ? rect : null }));
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  return () => {
    layout.mockRestore();
    if (original) Object.defineProperty(Element.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  };
}

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

it.each(["protected.ucpathUserId", "protected.ucpathPassword", "security.duo"])("follows a delayed and replaced %s control until the operator moves focus", async target => {
  function Arrival() {
    const content = useRef<HTMLDivElement>(null);
    useSettingsSearchArrival(content, { target, section: "account", visit: 1, hold: true });
    return createElement("div", { ref: content }, createElement("div", { "data-settings-path": target }), createElement("input"));
  }
  const restore = arrivalLayout();
  try {
    const surface = await mountSurface(settingsStoryServer({ credentials: "empty" }).client, Arrival);
    const row = surface.querySelector("[data-settings-path]");
    const other = surface.querySelector("input");
    assert.ok(row && other);
    await frame();
    assert.ok(document.activeElement === row);
    const first = document.createElement("button");
    first.disabled = true;
    row.append(first);
    await frame();
    assert.ok(document.activeElement === row);
    first.disabled = false;
    await Promise.resolve();
    await frame();
    assert.ok(document.activeElement === first);
    const second = document.createElement("button");
    first.replaceWith(second);
    await Promise.resolve();
    await frame();
    assert.ok(document.activeElement === second);
    other.focus();
    second.replaceWith(first);
    await Promise.resolve();
    await frame();
    assert.ok(document.activeElement === other);
  } finally {
    restore();
  }
});

it.each([
  { name: "ucpathUserId", moved: true }, { name: "ucpathPassword", moved: true }, { name: "ucpathPassword", moved: false },
])("lands a delayed Account $name only when focus has stayed put (moved = $moved)", async ({ name, moved }) => {
  const story = settingsStoryServer({ credentials: "empty" });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof story.client.editableSettings>>>();
  const restore = arrivalLayout();
  try {
    const dom = await mountSettingsPage({ ...story.client, editableSettings: () => pending.promise }, "credentials", {
      searchTarget: `protected.${name}`, backToRun: true,
      accountPage: { values: {}, details: async () => { throw new Error("unexpected profile edit"); } },
    });
    const search = dom.querySelector<HTMLInputElement>('[aria-label="Search settings"]');
    assert.ok(search);
    if (moved) {
      search.focus();
      assert.equal(document.activeElement === search, true);
    }
    await act(async () => pending.resolve(await story.client.editableSettings()));
    const control = () => dom.querySelector(`[data-settings-path="protected.${name}"] button`);
    await vi.waitFor(() => assert.ok(control()));
    await frame();
    assert.equal(document.activeElement === (moved ? search : control()), true);
  } finally {
    restore();
  }
});

it.each(["empty", "saved"] as const)("uses fresh credential facts for first Duo after a failed read with %s fields", async credentials => {
  const story = settingsStoryServer({ credentials });
  const retry = Promise.withResolvers<Response>();
  const begin = vi.fn(async () => "Setup is busy. Try later.");
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: async (url) => {
    assert.equal(new URL(url).pathname, "/api/v1/settings/editable");
    if (++reads === 1) throw new TypeError("synthetic settings read failure");
    return reads === 2 ? retry.promise : story.fetchImpl("http://relay.story.test/api/v1/settings/editable");
  } });
  const dom = await mountSettingsPage(client, "account", {
    accountPage: { values: {}, duoNotSetUp: true, onDuoSetup: begin, details: async () => { throw new Error("unexpected change"); } },
  });
  const duo = () => dom.querySelector('[data-settings-path="security.duo"]');
  const setup = () => {
    const button = duo()?.querySelector("button");
    assert.ok(button);
    return button;
  };
  const guidance = () => duo()?.textContent ?? "";
  const missing = /UCSD username and password required/u;
  assert.match(dom.textContent ?? "", /Could not load credentials/u);
  assert.doesNotMatch(guidance(), missing);
  assert.equal(setup().disabled, true);
  await act(async () => overlayButton("Retry").click());
  assert.equal(reads, 2);
  assert.doesNotMatch(guidance(), missing);
  assert.equal(setup().disabled, true);
  await act(async () => setup().click());
  assert.equal(begin.mock.calls.length, 0);
  const fresh = await story.fetchImpl("http://relay.story.test/api/v1/settings/editable");
  await act(async () => retry.resolve(fresh));
  assert.equal(setup().disabled, credentials === "empty");
  assert.equal(missing.test(guidance()), credentials === "empty");
  await act(async () => setup().click());
  assert.equal(reads, credentials === "saved" ? 3 : 2);
  assert.equal(begin.mock.calls.length, credentials === "saved" ? 1 : 0);
  assert.equal(duo()?.querySelector('[role="alert"]')?.textContent, credentials === "saved" ? "Setup is busy" : undefined);
});

it("withdraws the missing-fields instruction while refreshing and after an unavailable protected read", async () => {
  const empty = settingsStoryServer({ credentials: "empty" });
  const unknown = settingsStoryServer({ credentials: "unavailable" });
  const refreshing = Promise.withResolvers<Response>();
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: (url, init) =>
    ++reads === 1 ? empty.fetchImpl(url, init) : refreshing.promise,
  });
  const render = mountReopenable(client, () => createElement(SettingsPage, {
    navigation: { section: "account", onClose: () => undefined, onSection: () => undefined },
    profile: { actorId: "local-operator", profileName: "", descriptorFingerprint: "d".repeat(64),
      accountPage: { values: {}, duoNotSetUp: true, onDuoSetup: async () => { throw new Error("unexpected setup"); },
        details: async () => { throw new Error("unexpected change"); } } },
  }));
  const duo = () => {
    const row = host?.querySelector('[data-settings-path="security.duo"]');
    assert.ok(row);
    return row;
  };
  const missing = /UCSD username and password required/u;
  await render(true);
  assert.match(duo().textContent, missing);
  await render(false);
  await render(true);
  assert.equal(reads, 2);
  assert.ok(host?.querySelector('[data-settings-stale]'));
  assert.doesNotMatch(duo().textContent, missing);
  assert.equal(duo().querySelector("button")?.disabled, true);
  const fresh = await unknown.fetchImpl("http://relay.story.test/api/v1/settings/editable");
  await act(async () => refreshing.resolve(fresh));
  assert.ok(host);
  assert.match(host.textContent, /Credentials unavailable/u);
  assert.equal(host.querySelector(".settings-tab-body > .settings-save-problem")?.textContent, "Credentials unavailable, reopen Settings");
  assert.doesNotMatch(host.querySelector(".settings-university-access")?.textContent ?? "", /Credentials unavailable/u);
  assert.doesNotMatch(duo().textContent, missing);
  assert.equal(duo().querySelector("button")?.disabled, true);
});

it.each(["empty", "saved"] as const)("focuses the sample Duo link after reveal and follows keyboard visits with %s UCSD fields", async credentials => {
  const story = settingsStoryServer({ credentials });
  const onSection = vi.fn(), begin = vi.fn(async () => undefined);
  const duoKeys = {
    read: async () => ({ revision: 1, keys: [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Sample key", addedAt: "2026-11-01T10:00:00.000Z" }] }),
    change: async () => { throw new Error("unexpected key change"); },
  };
  let revealed = false, missing = true;
  const render = mountReopenable(story.client, () => createElement(FirstScreenRevealedContext, { value: revealed },
    createElement(DashboardAccessContext, { value: "sample" }, createElement(SettingsPage, {
      navigation: { section: "account", searchTarget: "security.duo", onClose: () => undefined, onSection },
      profile: { actorId: "local-operator", profileName: "", descriptorFingerprint: "d".repeat(64),
        accountPage: { values: {}, duoNotSetUp: missing, duoKeys,
          onDuoSetup: begin, details: async () => { throw new Error("unexpected change"); } } },
    }))));
  const row = () => host?.querySelector<HTMLElement>('[data-settings-path="security.duo"]');
  const restore = arrivalLayout();
  try {
    await render(true);
    await frame();
    assert.ok(row());
    assert.equal(document.activeElement !== row(), true);
    revealed = true;
    await render(true);
    await frame();
    assert.equal(document.activeElement === row(), true);
    assert.equal(row()?.getAttribute("role"), "group");
    assert.equal(row()?.getAttribute("aria-label"), "Duo security key");
    const setup = row()?.querySelector("button");
    assert.equal(setup?.textContent, "Set up Duo");
    assert.equal(setup?.disabled, true);
    setup?.click();
    assert.equal(begin.mock.calls.length, 0);
    const search = host?.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    assert.ok(search);
    await act(async () => {
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Duo security key");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.ok(host?.querySelector('a[href="?settings=account&settingsTarget=security.duo"]'));
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.deepEqual(onSection.mock.calls, [["account", "security.duo"]]);
    await frame();
    assert.equal(document.activeElement === row(), true);
    const previous = row();
    missing = false;
    await render(true);
    await frame();
    assert.equal(row() !== previous, true);
    for (const label of ["Rename Sample key", "Remove Sample key", "Set up again"]) {
      assert.equal(host?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.disabled, true);
    }
    assert.equal(document.activeElement === row(), true);
    search.focus();
    missing = true;
    await render(true);
    await frame();
    assert.equal(document.activeElement === search, true);
    assert.equal(story.commands.length, 0);
  } finally {
    restore();
  }
});
