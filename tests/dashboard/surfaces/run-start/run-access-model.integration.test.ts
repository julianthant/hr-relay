// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { settingsStoryServer } from "../../../support/fixtures/dashboard/settings-story-fixtures.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const duo = { check: "browser.duo-key", status: "fail" } as const;
const signIn = { check: "secrets.ucpath-sso", status: "fail", summary: "Sign-in unavailable" } as const;
const outage = { check: "endpoint.crm.prod", status: "fail" } as const;
const combined = h.readiness([outage, duo, signIn]);

it("opens the username from keyboard review once and preserves input after cancellation", async () => {
  const onFixCheck = vi.fn();
  const props = { settingsFix: { duoNotSetUp: true, open: onFixCheck } };
  const settings = settingsStoryServer({ credentials: "empty" });
  const readPreflight = vi.fn(async () => combined);
  const dialog = await h.openDialog(h.stubClient({
    readPreflight, editableSettings: options => settings.client.editableSettings(options),
  }));
  await dialog.rerender(props);
  assert.deepEqual(onFixCheck.mock.calls, []);
  await dialog.type(h.TYPED);
  assert.equal(await dialog.enter({ on: document.body }), true);
  assert.deepEqual(onFixCheck.mock.calls, [["account", "protected.ucpathUserId"]]);
  const before = readPreflight.mock.calls.length;
  await dialog.rerender({ ...props, hidden: true });
  await dialog.rerender(props);
  assert.equal(readPreflight.mock.calls.length, before + 1);
  assert.equal(onFixCheck.mock.calls.length, 1);
  assert.equal(document.activeElement?.textContent, "Add username");
  assert.equal(dialog.disabled("Start run"), true);
  assert.match(dialog.text(), /3 checks failed/u);
  await dialog.press("1 Input");
  assert.equal(dialog.typedInput().value, h.TYPED);
  assert.deepEqual(h.closed, []);
  assert.equal(window.sessionStorage.length, 0);
});

it("opens the password before Duo when only the username is present", async () => {
  const settings = await settingsStoryServer().client.editableSettings();
  const store = settings.protectedSettings;
  assert.equal(store.state, "available");
  delete store.entries.ucpathPassword;
  store.readback.entries.ucpathPassword = { present: false };
  const onFixCheck = vi.fn();
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => combined, editableSettings: async () => settings }));
  await dialog.rerender({ settingsFix: { duoNotSetUp: true, open: onFixCheck } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.deepEqual(onFixCheck.mock.calls, [["account", "protected.ucpathPassword"]]);
});

it("discards a delayed credential read when the replacement check reports an outage", async () => {
  const settings = settingsStoryServer({ credentials: "empty" });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof settings.client.editableSettings>>>();
  const onFixCheck = vi.fn();
  const props = { settingsFix: { duoNotSetUp: true, open: onFixCheck } };
  let report = combined;
  const editableSettings = vi.fn(() => pending.promise);
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => report, editableSettings }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(editableSettings.mock.calls.length, 1);
  assert.equal(dialog.disabled("Start run"), true);
  await dialog.rerender({ ...props, hidden: true });
  report = h.readiness([outage]);
  await dialog.rerender(props);
  await act(async () => pending.resolve(await settings.client.editableSettings()));
  assert.equal(onFixCheck.mock.calls.length, 0);
  assert.match(dialog.text(), /reach CRM/u);
  assert.equal(dialog.disabled("Start run"), true);
});

it("keeps configured access, local checks and sample refusals out of Account", async () => {
  const onFixCheck = vi.fn();
  const props = { settingsFix: { duoNotSetUp: false, open: onFixCheck } };
  const settings = settingsStoryServer();
  let report = combined;
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => report, editableSettings: options => settings.client.editableSettings(options),
  }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(dialog.disabled("Start run"), true);
  assert.ok(document.querySelector("[data-run-check-fix]") === null);
  for (const next of [h.READY, h.readiness([{ check: "config.valid", status: "pass" }]),
    { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: "Sample dashboard" } as const]) {
    await dialog.rerender({ ...props, hidden: true });
    report = next;
    await dialog.rerender(props);
    assert.equal(dialog.disabled("Start run"), next.state === "unavailable");
  }
  assert.equal(onFixCheck.mock.calls.length, 0);
  assert.deepEqual(h.closed, []);
});

it("keeps combined failures out of Account when credential presence cannot be read", async () => {
  const onFixCheck = vi.fn();
  const settings = settingsStoryServer({ credentials: "unavailable" });
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => combined, editableSettings: options => settings.client.editableSettings(options),
  }));
  await dialog.rerender({ settingsFix: { duoNotSetUp: true, open: onFixCheck } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(onFixCheck.mock.calls.length, 0);
  assert.match(dialog.text(), /verify UCSD sign-in settings/u);
  assert.equal(dialog.disabled("Start run"), true);
});

it("leaves passing and local workflows alone without reading protected settings", async () => {
  const onFixCheck = vi.fn();
  const editableSettings = vi.fn(async () => {
    throw new Error("Unexpected settings read");
  });
  const props = { settingsFix: { duoNotSetUp: true, open: onFixCheck } };
  let report = h.readiness([{ check: "config.valid", status: "pass" }]);
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => report, editableSettings }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(dialog.disabled("Start run"), false);
  await dialog.rerender({ ...props, hidden: true });
  report = h.READY;
  await dialog.rerender({ settingsFix: { duoNotSetUp: false, open: onFixCheck } });
  assert.equal(dialog.disabled("Start run"), false);
  assert.deepEqual([onFixCheck.mock.calls.length, editableSettings.mock.calls.length], [0, 0]);
});

it("does not offer to fix Duo when its setup status is unknown", async () => {
  const open = vi.fn();
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => h.readiness([duo]) }));
  await dialog.rerender({ settingsFix: { open } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.match(dialog.text(), /couldn’t verify the Duo security key/u);
  assert.ok(h.buttons().some(button => h.buttonName(button) === "Check again: Duo security key"));
  assert.ok(document.querySelector("[data-run-check-fix]") === null);
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual(open.mock.calls, []);
});
