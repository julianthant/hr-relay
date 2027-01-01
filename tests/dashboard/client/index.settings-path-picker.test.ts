// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot,type Root } from "react-dom/client";
import { afterEach,describe,it } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../src/models/failures/error-catalog.js";
import { SettingsPathPicker } from "../../../src/dashboard/surfaces/settings/general/settings-path-picker.js";
import type { NativePathPickerResponse } from "../../../src/models/dashboard/native-path-picker.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { if (root !== undefined) act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function pickerClient(pickSettingsPath: DashboardClient["pickSettingsPath"]): DashboardClient {
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: () => { throw new Error("Unexpected picker request"); } });
  return { ...client, pickSettingsPath };
}

async function mount(pickSettingsPath: DashboardClient["pickSettingsPath"], onSelected: (path: string) => void) {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const client = pickerClient(pickSettingsPath);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(SettingsPathPicker, { field: "paths.i9CheckTrackerPath", label: "Duo credential file",
      value: "/tmp/private/duo.json", disabled: false, onSelected }) })));
  return host;
}

describe("native Paths picker control", () => {

  it("uses concise host and timeout messages without changing the path", async () => {
    let reason: "busy" | "timeout" | "unsupported-platform" | "dialog-failed" = "timeout";
    const selected: string[] = [];
    const surface = await mount(() => Promise.resolve({ state: "unavailable", field: "paths.i9CheckTrackerPath", reason }), path => selected.push(path));
    const button = surface.querySelector("button");
    if (!(button instanceof HTMLButtonElement)) throw new Error("picker button missing");
    for (const [next, code] of [["busy", "SETTINGS_PATH_PICKER_BUSY"], ["timeout", "SETTINGS_PATH_PICKER_TIMEOUT"], ["unsupported-platform", "SETTINGS_PATH_PICKER_UNSUPPORTED"],
      ["dialog-failed", "SETTINGS_PATH_PICKER_FAILED"]] as const) {
      reason = next;
      await act(async () => { button.click(); await Promise.resolve(); });
      assert.equal(surface.querySelector('[role="alert"]')?.textContent, formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text);
    }
    assert.deepEqual(selected, []);
  });
});

async function pendingPicker() {
  const selected: string[] = [];
  const replies: PromiseWithResolvers<NativePathPickerResponse>[] = [];
  const client = pickerClient(() => {
    const reply = Promise.withResolvers<NativePathPickerResponse>();
    replies.push(reply);
    return reply.promise;
  });
  const surface = document.createElement("div");
  host = surface;
  document.body.append(surface);
  root = createRoot(surface);
  const render = async (requestKey: number, visible = true) => {
    await act(async () => root?.render(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey,
        children: visible ? createElement(SettingsPathPicker, {
          field: "paths.i9CheckTrackerPath", label: "Duo credential file", value: "/tmp/private/duo.json",
          disabled: false, onSelected: path => selected.push(path),
        }) : null }) })));
  };
  await render(0);
  const button = surface.querySelector("button");
  assert.ok(button instanceof HTMLButtonElement);
  await act(async () => button.click());
  assert.equal(button.disabled, true);
  return { surface, render, replies, selected, button };
}

it.each(["selected", "unavailable", "rejected"])("ignores a detached %s reply after reopening with the same client", async outcome => {
  const { surface, render, replies, selected, button } = await pendingPicker();
  await render(0, false);
  assert.equal(button.isConnected, false);
  await render(0);
  const reopened = surface.querySelector("button");
  assert.ok(reopened instanceof HTMLButtonElement);
  await act(async () => reopened.click());
  await act(async () => {
    if (outcome === "rejected") replies[0].reject(new Error("picker failed"));
    else replies[0].resolve(outcome === "selected"
      ? { state: "selected", field: "paths.i9CheckTrackerPath", path: "/tmp/late.json" }
      : { state: "unavailable", field: "paths.i9CheckTrackerPath", reason: "dialog-failed" });
  });
  assert.deepEqual(selected, []);
  assert.ok(surface.querySelector('[role="alert"]') === null);
  assert.equal(reopened.disabled, true);
  await act(async () => replies[1].resolve({ state: "selected", field: "paths.i9CheckTrackerPath", path: "/tmp/current.json" }));
  assert.deepEqual(selected, ["/tmp/current.json"]);
  assert.equal(reopened.disabled, false);
});

it("releases the same control on scope change and keeps a newer pick busy after a stale rejection", async () => {
  const { surface, render, replies, selected, button } = await pendingPicker();
  await render(1);
  assert.ok(surface.querySelector("button") === button);
  assert.equal(button.disabled, false);
  await act(async () => button.click());
  await act(async () => replies[0].reject(new Error("old scope")));
  assert.equal(button.disabled, true);
  assert.ok(surface.querySelector('[role="alert"]') === null);
  await act(async () => replies[1].resolve({ state: "cancelled", field: "paths.i9CheckTrackerPath" }));
  assert.equal(button.disabled, false);
  assert.deepEqual(selected, []);
  assert.ok(surface.querySelector('[role="alert"]') === null);
});

it("shows the picker failure when the current request aborts without a cancellation reply", async () => {
  const { surface, replies, selected, button } = await pendingPicker();
  await act(async () => replies[0].reject(new DOMException("Cancelled", "AbortError")));
  assert.equal(button.disabled, false);
  assert.deepEqual(selected, []);
  assert.equal(surface.querySelector('[role="alert"]')?.textContent, formatErrorCatalogFailure(createErrorCatalogFailure("SETTINGS_PATH_PICKER_FAILED", {})).text);
});

for (const replacement of ["client", "scope", "field", "value", "disabled"] as const) {
  for (const responseState of ["selected", "unavailable"] as const) {
    it(`ignores a delayed ${responseState} picker reply after ${replacement} changes`, async () => {
      const selected: string[] = [];
      let resolveReply: ((value: Awaited<ReturnType<DashboardClient["pickSettingsPath"]>>) => void) | undefined;
      const client = pickerClient(() => new Promise(resolve => { resolveReply = resolve; }));
      host = document.createElement("div"); document.body.append(host); root = createRoot(host);
      const render = async (changed: boolean) => {
        await act(async () => root?.render(createElement(DashboardClientProvider, { client: changed && replacement === "client" ? { ...client } : client,
          children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey: changed && replacement === "scope" ? 1 : 0,
            children: createElement(SettingsPathPicker, { field: changed && replacement === "field" ? "paths.reportsDir" : "paths.i9CheckTrackerPath",
              label: "Duo credential file", value: changed && replacement === "value" ? "/tmp/changed.json" : "/tmp/private/duo.json",
              disabled: changed && replacement === "disabled", onSelected: path => selected.push(path) }) }) })));
      };
      await render(false);
      const button = host.querySelector("button"); assert.ok(button instanceof HTMLButtonElement);
      await act(async () => button.click()); assert.ok(resolveReply);
      await render(true);
      await act(async () => resolveReply?.(responseState === "selected"
        ? { state: "selected", field: "paths.i9CheckTrackerPath", path: "/tmp/late.json" }
        : { state: "unavailable", field: "paths.i9CheckTrackerPath", reason: "dialog-failed" }));
      assert.deepEqual(selected, []); assert.equal(host.querySelector('[role="alert"]') === null, true);
      assert.equal(button.disabled, replacement === "disabled");
    });
  }
}
