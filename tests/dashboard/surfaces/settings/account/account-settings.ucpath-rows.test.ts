// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { ProtectedPencilRow } from "../../../../../src/dashboard/surfaces/settings/providers/protected-pencil-row.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });

const SAVED_PASSWORD = "saved-placeholder-secret";
const calls: string[] = [];
type Draft = Partial<Record<"ucpathUserId" | "ucpathPassword", { kind: "set"; raw: string; explicit?: true }>>;
function fakeEditor(draft: Draft = {}, failedNames: string[] = []): never {
  return {
    editor: { state: "loaded", document: { protectedSettings: { state: "available", rows: [{ name: "ucpathUserId", label: "UCPath user ID", purpose: "p" }, { name: "ucpathPassword", label: "UCPath password", purpose: "p" }],
      entries: { ucpathUserId: { value: "ucp-user", valueId: "a" }, ucpathPassword: { value: SAVED_PASSWORD, valueId: "b" } } } } },
    readProblem: undefined,
    protectedEditor: {
      locked: false, savingNames: Object.keys(draft).filter(name => !failedNames.includes(name)),
      save: { state: "idle" }, draft, errors: {}, setExplicitSave: () => {},
      reset: (name: string) => { calls.push(`reset ${name}`); },
      submit: (name: string) => { calls.push(`submit ${name}`); }, update: () => {}, clear: () => {},
    },
  } as never;
}
type Access = "installed" | "sample" | "unavailable";
async function mount(name: "ucpathUserId" | "ucpathPassword", label: string, { draft = {}, failedNames = [] }: { draft?: Draft; failedNames?: string[] } = {}) {
  calls.length = 0;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const editor = fakeEditor(draft, failedNames);
  const render = (access: Access) => act(async () => root?.render(createElement(DashboardAccessContext, { value: access },
    createElement(ToastProvider, { children: createElement(ProtectedPencilRow, { editor, name, label, description: "d" }) }))));
  await render("installed");
  return render;
}
const dialog = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[role="dialog"]');
const press = (name: string) => act(async () => { [...(dialog()?.querySelectorAll("button") ?? [])].find(item => item.textContent === name)?.click(); });
const save = (): HTMLButtonElement | undefined => [...(dialog()?.querySelectorAll("button") ?? [])].find(item => item.textContent === "Save");
const pencil = (label: string) => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

describe("Settings > Account UCPath rows", () => {
  it("labels the served UCSD username and its edit control", async () => {
    await mount("ucpathUserId", "UCSD username");
    assert.match(host?.textContent ?? "", /UCSD usernameucp-user/u);
    assert.ok(pencil("Edit UCSD username"));
  });

  it("shows the typed username while a save waits, and the served one after it fails", async () => {
    await mount("ucpathUserId", "UCSD username", { draft: { ucpathUserId: { kind: "set", raw: "typed-user" } } });
    assert.match(host?.textContent ?? "", /UCSD usernametyped-user/u);
    act(() => root?.unmount()); host?.remove();
    await mount("ucpathUserId", "UCSD username", { draft: { ucpathUserId: { kind: "set", raw: "typed-user" } }, failedNames: ["ucpathUserId"] });
    assert.match(host?.textContent ?? "", /UCSD usernameucp-user/u);
  });

  it("opens Edit UCSD username with the saved username, Cancel and Save", async () => {
    await mount("ucpathUserId", "UCSD username");
    await act(async () => pencil("Edit UCSD username")?.click());
    assert.ok(dialog()?.textContent?.startsWith("Edit UCSD username"));
    assert.equal(dialog()?.querySelector<HTMLInputElement>("input")?.value, "ucp-user");
  });

  it("opens the UCPath password dialog empty and never holds the saved secret", async () => {
    await mount("ucpathPassword", "UCSD password");
    assert.doesNotMatch(document.body.innerHTML, new RegExp(SAVED_PASSWORD, "u"));
    await act(async () => pencil("Edit UCSD password")?.click());
    assert.ok(dialog()?.textContent?.startsWith("Edit UCSD password"));
    const field = dialog()?.querySelector<HTMLInputElement>("input");
    assert.equal(field?.value, "");
    assert.doesNotMatch(document.body.innerHTML, new RegExp(SAVED_PASSWORD, "u"));
  });

  for (const [why, name, label, draft] of [
    ["nothing is typed", "ucpathPassword", "UCSD password", {}],
    ["the typed value is blank", "ucpathPassword", "UCSD password", { ucpathPassword: { kind: "set", raw: "   " } }],
    ["the typed username is the saved one", "ucpathUserId", "UCSD username", { ucpathUserId: { kind: "set", raw: " ucp-user " } }],
  ] as const) it(`keeps Save off and sends nothing while ${why}`, async () => {
    await mount(name, label, { draft });
    await act(async () => pencil(`Edit ${label}`)?.click());
    assert.equal(save()?.disabled, true);
    await press("Save");
    assert.deepEqual(calls, []);
    assert.ok(dialog());
  });

  it("turns Save on for a changed username", async () => {
    await mount("ucpathUserId", "UCSD username", { draft: { ucpathUserId: { kind: "set", raw: "ucp-other" } } });
    await act(async () => pencil("Edit UCSD username")?.click());
    assert.equal(save()?.disabled, false);
  });

  it("Save submits the draft and closes; Cancel resets it and returns focus to the pencil", async () => {
    await mount("ucpathPassword", "UCSD password", { draft: { ucpathPassword: { kind: "set", raw: "new-secret" } } });
    await act(async () => pencil("Edit UCSD password")?.click());
    await press("Save");
    assert.deepEqual(calls, ["submit ucpathPassword"]);
    assert.equal(dialog() === null, true);
    calls.length = 0;
    const trigger = pencil("Edit UCSD password");
    assert.ok(trigger);
    await act(async () => trigger.click());
    await press("Cancel");
    assert.deepEqual(calls, ["reset ucpathPassword"]);
    await vi.waitFor(() => assert.ok(document.activeElement === trigger, "Cancel restores focus to the UCPath password pencil"));
  });

  it.each(["sample", "unavailable"] as const)("discards an open explicit password draft without saving when access becomes %s", async access => {
    const render = await mount("ucpathPassword", "UCSD password", { draft: { ucpathPassword: { kind: "set", raw: "typed-secret", explicit: true } } });
    await act(async () => pencil("Edit UCSD password")?.click());
    assert.ok(dialog());
    await render(access);
    assert.equal(dialog() === null, true);
    assert.deepEqual(calls, ["reset ucpathPassword"]);
    assert.doesNotMatch(document.body.innerHTML, /typed-secret/u);
  });

  it("keeps an explicit draft whose Save is still pending while access stays installed", async () => {
    const render = await mount("ucpathPassword", "UCSD password", { draft: { ucpathPassword: { kind: "set", raw: "new-secret", explicit: true } } });
    await act(async () => pencil("Edit UCSD password")?.click());
    await press("Save");
    await render("installed");
    assert.deepEqual(calls, ["submit ucpathPassword"]);
  });
});
