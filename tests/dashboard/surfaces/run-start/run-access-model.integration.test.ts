// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState, type ReactElement } from "react";
import { afterEach, it, vi } from "vitest";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { createSettingsQueries } from "../../../../src/dashboard/client/queries/settings-queries.js";
import { createDashboardTransport } from "../../../../src/dashboard/client/transport.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { PreflightRerunCommandRequestSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_LAUNCH_SETTINGS } from "../../../support/fixtures/dashboard/fixture-settings.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { launchSettingsFixture, settingsStoryServer } from "../../../support/fixtures/dashboard/settings-story-fixtures.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { assertCheckingStart, settleAll, snapshot, typed } from "./run-start.dialog-plan.js";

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
    readPreflight, launchSettings: options => settings.client.launchSettings(options),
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

it.each(["untouched", "input", "close"] as const)("keeps keyboard landing after delayed Account return (%s)", async landing => {
  const open = vi.fn();
  const planned = vi.fn(async () => { throw new Error("Unexpected plan"); });
  const executed = vi.fn(async () => { throw new Error("Unexpected command"); });
  const pending = Promise.withResolvers<ReturnType<typeof h.readiness>>();
  const settings = settingsStoryServer({ credentials: "saved" });
  const report = h.readiness([duo]);
  const readPreflight = vi.fn<() => Promise<typeof report>>()
    .mockResolvedValueOnce(report).mockImplementation(() => pending.promise);
  const props = { settingsFix: { duoNotSetUp: true, open } };
  const dialog = await h.openDialog(h.stubClient({
    readPreflight, launchSettings: options => settings.client.launchSettings(options),
    submitStartPlan: planned, executeCommand: executed,
  }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.deepEqual(open.mock.calls, [["account", "security.duo"]]);
  await dialog.rerender({ ...props, hidden: true });
  await dialog.rerender(props);
  assert.equal(readPreflight.mock.calls.length, 2);
  assert.match(dialog.text(), /Checking/u);
  const option = h.buttons().find(button => h.buttonName(button) === "1 Input");
  const close = document.querySelector<HTMLButtonElement>(".launch-dialog .ds-dialog-close");
  assert.ok(option);
  assert.ok(close);
  assert.equal(document.activeElement === close, true);
  if (landing !== "untouched") {
    option.focus();
    assert.equal(document.activeElement === option, true);
  }
  if (landing === "close") {
    close.focus();
    assert.equal(document.activeElement === close, true);
  }
  await act(async () => pending.resolve(report));
  await settleAll();
  const fix = document.querySelector('[data-run-check-fix="browser.duo-key"]');
  assert.ok(fix);
  const expectedFocus = { untouched: fix, input: option, close };
  assert.equal(document.activeElement === expectedFocus[landing], true, "focus after readiness");
  assert.equal(dialog.disabled("Start run"), true);
  assert.deepEqual([planned.mock.calls, executed.mock.calls, h.closed], [[], [], []]);
  await dialog.press("1 Input");
  assert.equal(dialog.typedInput().value, h.TYPED);
});

it("keeps moved focus and the review open through a later background readiness read", async () => {
  const open = vi.fn();
  const report = h.readiness([duo]);
  const refreshed = Promise.withResolvers<typeof report>();
  let readiness = Promise.resolve(report);
  const readPreflight = vi.fn(() => readiness);
  const emptyKeys = () => ({ read: async () => ({ revision: 2, keys: [] }) });
  const props = { settingsFix: { duoKeys: emptyKeys(), open } };
  const dialog = await h.openDialog(h.stubClient({ readPreflight }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.deepEqual(open.mock.calls, [["account", "security.duo"]]);
  await dialog.rerender({ ...props, hidden: true });
  await dialog.rerender(props);
  await settleAll();
  const fix = () => document.querySelector('[data-run-check-fix="browser.duo-key"]');
  assert.ok(fix());
  assert.equal(document.activeElement === fix(), true, "completed return lands on review");
  const option = h.buttons().find(button => h.buttonName(button) === "1 Input");
  assert.ok(option);
  option.focus();
  const reads = readPreflight.mock.calls.length;
  readiness = refreshed.promise;
  await dialog.rerender({ settingsFix: { duoKeys: emptyKeys(), open } });
  assert.equal(readPreflight.mock.calls.length, reads + 1);
  assert.match(dialog.text(), /Checking/u);
  await act(async () => refreshed.resolve(report));
  await settleAll();
  assert.ok(fix());
  assert.equal(document.activeElement === option, true, "background read keeps operator focus");
  assert.equal(open.mock.calls.length, 1);
});

function RestoredReview({ children }: { readonly children?: ReactElement }) {
  const [route, setRoute] = useState<AppRouteState>({ start: true, view: { launchServed: h.WORKFLOW_ID, launchStage: "Start", launchCustomize: false } });
  return createElement(ViewNavigationProvider, { route, setRoute, children });
}

it("waits for the operator to open Account after a reload restores the review", async () => {
  const open = vi.fn();
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => h.readiness([duo]) }), undefined, undefined,
    element => createElement(RestoredReview, null, element));
  await dialog.rerender({ settingsFix: { duoNotSetUp: true, open } });
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  const fix = document.querySelector<HTMLButtonElement>('[data-run-check-fix="browser.duo-key"]');
  assert.ok(fix);
  assert.deepEqual(open.mock.calls, []);
  await act(async () => fix.click());
  assert.deepEqual(open.mock.calls, [["account", "security.duo"]]);
});

it.each([false, true])("keeps saved synthetic credentials out of launcher responses, rerun = %s", async rerun => {
  const story = settingsStoryServer();
  const responses: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://relay.test", fetchImpl: async url => {
    const response = await story.fetchImpl(url);
    responses.push(await response.clone().text());
    return response;
  } });
  const dialog = await h.openDialog(h.stubClient({ ...client, readPreflight: async () => combined,
    rerunValues: async () => ({ state: "available", snapshot }),
  }), { workflows: [typed], panelWorkflowId: typed.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) });
  if (!rerun) await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.disabled("Start live run"), true);
  assert.equal(responses.length, 1);
  assert.equal(/jordan\.lee|story-password/u.test(responses[0]), false);
  assert.match(dialog.text(), /could not verify UCSD sign-in\./u);
});

it("opens the password before Duo when only the username is present", async () => {
  const settings = await settingsStoryServer().client.editableSettings();
  const store = settings.protectedSettings;
  assert.equal(store.state, "available");
  delete store.entries.ucpathPassword;
  store.readback.entries.ucpathPassword = { present: false };
  const onFixCheck = vi.fn();
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => combined, launchSettings: async () => launchSettingsFixture(settings) }));
  await dialog.rerender({ settingsFix: { duoNotSetUp: true, open: onFixCheck } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.deepEqual(onFixCheck.mock.calls, [["account", "protected.ucpathPassword"]]);
});

it("discards a delayed credential read when the replacement check reports an outage", async () => {
  const settings = settingsStoryServer({ credentials: "empty" });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof settings.client.launchSettings>>>();
  const onFixCheck = vi.fn();
  const props = { settingsFix: { duoNotSetUp: true, open: onFixCheck } };
  let report = combined;
  const launchSettings = vi.fn(() => pending.promise);
  const readPreflight = vi.fn(async () => report);
  const submitStartPlan = vi.fn(async () => h.planResponse("5a000000-0000-4000-8000-000000000001"));
  const dialog = await h.openDialog(h.stubClient({ readPreflight, launchSettings, submitStartPlan }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(readPreflight.mock.calls.length, 1);
  assert.equal(launchSettings.mock.calls.length, 1);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.equal(dialog.disabled("Start run"), false);
  assertCheckingStart();
  await dialog.press("Start run");
  assert.deepEqual(submitStartPlan.mock.calls, []);
  await dialog.rerender({ ...props, hidden: true });
  report = h.readiness([outage]);
  await dialog.rerender(props);
  assert.match(dialog.text(), /reach CRM/u);
  await act(async () => pending.resolve(await settings.client.launchSettings()));
  assert.equal(readPreflight.mock.calls.length, 2);
  assert.equal(launchSettings.mock.calls.length, 1);
  assert.deepEqual(h.closed, []);
  assert.equal(onFixCheck.mock.calls.length, 0);
  assert.deepEqual(submitStartPlan.mock.calls, []);
  assert.match(dialog.text(), /reach CRM/u);
  assert.equal(dialog.disabled("Start run"), true);
});

it("keeps configured access, local checks and sample refusals out of Account", async () => {
  const onFixCheck = vi.fn();
  const props = { settingsFix: { duoNotSetUp: false, open: onFixCheck } };
  const settings = settingsStoryServer();
  let report = combined;
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => report, launchSettings: options => settings.client.launchSettings(options),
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

it.each([
  { credentials: "unavailable" }, { credentials: "empty", runtime: "restart-required" },
] as const)("keeps combined failures out of Account with unverified settings %j", async options => {
  const onFixCheck = vi.fn();
  const settings = settingsStoryServer(options);
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => combined, launchSettings: options => settings.client.launchSettings(options),
  }));
  await dialog.rerender({ settingsFix: { duoNotSetUp: true, open: onFixCheck } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(onFixCheck.mock.calls.length, 0);
  assert.match(dialog.text(), /verify UCSD sign-in settings/u);
  assert.equal(dialog.disabled("Start run"), true);
});

it.each([false, true])("identifies an unavailable settings read and requires explicit recovery, rerun = %s", async rerun => {
  const open = vi.fn();
  const planned = vi.fn(async () => { throw new Error("Unexpected launch plan"); });
  const executed = vi.fn(async () => { throw new Error("Unexpected launch command"); });
  const pending = Promise.withResolvers<void>();
  const rerunPreflight = vi.fn(async (request: unknown) => {
    const command = PreflightRerunCommandRequestSchema.parse(request);
    await pending.promise;
    assert.equal(h.READY.state, "present");
    assert.ok(command.target.expectedDescriptorFingerprint);
    return { state: "completed" as const, commandId: command.commandId, report: {
      ...h.READY.report, configFingerprint: command.target.expectedConfigFingerprint, descriptorFingerprint: command.target.expectedDescriptorFingerprint,
    } };
  });
  const settings = await settingsStoryServer().client.launchSettings();
  let recovered = false;
  const fetchImpl = vi.fn(async (url: string) => {
    assert.equal(new URL(url).pathname, "/api/v1/settings/editable");
    assert.equal(new URL(url).search, "?view=launch");
    return recovered ? Response.json(settings) : Response.json({
      state: "error", code: "SYNTHETIC_SETTINGS_FAILURE", message: "Synthetic internal error", retryable: true,
    }, { status: 503 });
  });
  const queries = createSettingsQueries(createDashboardTransport({ baseUrl: "http://relay.test", fetchImpl }));
  const dialog = await h.openDialog(h.stubClient({
    launchSettings: options => queries.launchSettings(options), rerunPreflight, submitStartPlan: planned, executeCommand: executed,
    readPreflight: async () => recovered ? h.READY : combined,
    preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
    rerunValues: async () => ({ state: "available", snapshot }),
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: typed.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }),
  }), { workflows: [typed], panelWorkflowId: typed.workflowId,
    ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true } : {}) });
  const props = { settingsFix: { duoNotSetUp: true, open } };
  await dialog.rerender(props);
  if (!rerun) await dialog.type(h.TYPED);
  await act(async () => vi.waitFor(() => assert.ok(fetchImpl.mock.calls.length >= 3), { timeout: 5_000 }));
  await settleAll();
  if (dialog.stage() !== "Start") await dialog.press("Next");
  await settleAll();
  const checks = document.querySelector('section[aria-label="Checks"]');
  assert.ok(checks);
  const alert = checks.querySelector('[role="alert"]');
  assert.equal(alert?.textContent, "Relay could not check UCSD or Duo settings");
  assert.equal(alert?.querySelector("[title]") === null, true);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  await dialog.rerender(props);
  assert.equal(rerunPreflight.mock.calls.length, 0);

  recovered = true;
  const retry = alert?.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
  assert.ok(retry);
  await act(async () => retry.click());
  await settleAll();
  assert.equal(rerunPreflight.mock.calls.length, 1);
  assert.equal(checks.querySelector('[role="status"]')?.textContent, "Checking");
  assert.ok(document.activeElement?.closest(".launch-dialog"));
  assert.equal(dialog.disabled("Start live run"), true);
  await act(async () => pending.resolve());
  await settleAll();
  assert.equal(checks.querySelector('[role="status"]')?.textContent, "All checks passed");
  assert.equal(checks.querySelector('[role="alert"]') === null, true);
  assert.equal(dialog.disabled("Start live run"), false);
  assert.ok(document.activeElement?.closest(".launch-dialog"));
  assert.deepEqual([open.mock.calls, planned.mock.calls, executed.mock.calls, h.closed], [[], [], [], []]);
});

it("leaves passing and local workflows alone without reading protected settings", async () => {
  const onFixCheck = vi.fn();
  const launchSettings = vi.fn(async () => {
    throw new Error("Unexpected settings read");
  });
  const props = { settingsFix: { duoNotSetUp: true, open: onFixCheck } };
  let report = h.readiness([{ check: "config.valid", status: "pass" }]);
  const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => report, launchSettings }));
  await dialog.rerender(props);
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.equal(dialog.disabled("Start run"), false);
  await dialog.rerender({ ...props, hidden: true });
  report = h.READY;
  await dialog.rerender({ settingsFix: { duoNotSetUp: false, open: onFixCheck } });
  assert.equal(dialog.disabled("Start run"), false);
  assert.deepEqual([onFixCheck.mock.calls.length, launchSettings.mock.calls.length], [0, 0]);
});

it("does not offer to fix Duo when its setup status is unknown", async () => {
  const open = vi.fn();
  const readPreflight = vi.fn(async () => h.readiness([duo]));
  const dialog = await h.openDialog(h.stubClient({ readPreflight }));
  await dialog.rerender({ settingsFix: { open } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  assert.match(dialog.text(), /could not verify the Duo security key/u);
  assert.ok(h.buttons().some(button => h.buttonName(button) === "Check again: Duo security key"));
  assert.equal(document.querySelectorAll('[aria-label="Check results"] .ds-run-row:first-child [role="img"][aria-label="Failed"] svg').length, 1);
  assert.ok(document.querySelector("[data-run-check-fix]") === null);
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual(open.mock.calls, []);
  await dialog.rerender({ settingsFix: { open, duoNotSetUp: true } });
  assert.deepEqual(open.mock.calls, [["account", "security.duo"]]);
  await dialog.rerender({ settingsFix: { open, duoNotSetUp: false } });
  assert.ok(document.querySelector("[data-run-check-fix]") === null);
  assert.equal(readPreflight.mock.calls.length, 1);
  assert.equal(open.mock.calls.length, 1);
  assert.equal(dialog.disabled("Start run"), true);
  assert.deepEqual(h.closed, []);
});

it.each([
  { answer: "fail", landing: "Duo security key" },
  { answer: "pass", landing: "Other checks" },
] as const)("moves keyboard focus to $landing when Check again answers $answer", async ({ answer, landing }) => {
  const pending = Promise.withResolvers<void>();
  let report = h.readiness([duo]);
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => report,
    launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
    preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
    rerunPreflight: async request => {
      const command = PreflightRerunCommandRequestSchema.parse(request);
      await pending.promise;
      assert.equal(h.READY.state, "present");
      return { state: "completed" as const, commandId: command.commandId, report: {
        ...h.READY.report, configFingerprint: command.target.expectedConfigFingerprint, descriptorFingerprint: command.target.expectedDescriptorFingerprint,
      } };
    },
  }));
  await dialog.rerender({ settingsFix: { open: vi.fn() } });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  const button = h.buttons().find(candidate => h.buttonName(candidate) === "Check again: Duo security key");
  assert.ok(button);
  button.focus();
  await dialog.press("Check again: Duo security key");
  assert.equal(document.activeElement?.matches(".launch-dialog"), true);
  report = h.readiness([{ ...duo, status: answer }]);
  await act(async () => pending.resolve());
  await settleAll();
  assert.equal(document.activeElement?.textContent, landing);
});

it.each([false, true].flatMap(rerun => ["empty", "foreign", "stale", "unavailable", "nonempty"].map(inventoryState => ({ rerun, inventoryState }))))(
  "checks current Duo inventory ($inventoryState), rerun = $rerun", async ({ rerun, inventoryState }) => {
  const target = { profileId: "00000000-0000-4000-8000-000000000001", epoch: 7 };
  const inventory = vi.fn(async () => {
    if (inventoryState === "unavailable") return Response.json({ state: "error", code: "DUO_CREDENTIAL_UNAVAILABLE" }, { status: 503 });
    return Response.json({ ...target,
      ...(inventoryState === "foreign" ? { profileId: "00000000-0000-4000-8000-000000000002" } : {}),
      ...(inventoryState === "stale" ? { epoch: 6 } : {}),
      snapshot: { revision: 2, keys: inventoryState === "nonempty" ? [{ id: "a".repeat(64), shortId: "fixture", addedAt: "2026-01-01T00:00:00Z" }] : [] },
    });
  });
  const client = createDashboardClient({ baseUrl: "http://relay.test", fetchImpl: async url => {
    if (new URL(url).pathname === "/api/v1/profile/state") return Response.json({ state: "active", ...target, duoState: "ready" }, { headers: { "x-relay-session": "fixture-session" } });
    assert.equal(new URL(url).pathname, "/api/v1/profile/account/duo-keys");
    return inventory();
  } });
  const active = await client.readProfileSession();
  assert.equal(active.state, "active");
  assert.equal(active.duoState, "ready");
  const open = vi.fn(), planned = vi.fn(async () => { throw new Error("Unexpected plan"); }), executed = vi.fn(async () => { throw new Error("Unexpected command"); });
  let report = h.readiness([duo]);
  const dialog = await h.openDialog(h.stubClient({
    readPreflight: async () => report, submitStartPlan: planned, executeCommand: executed,
    rerunValues: async () => ({ state: "available", snapshot }),
  }), { workflows: [typed], panelWorkflowId: typed.workflowId,
    ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true } : {}) });
  const props = { settingsFix: { duoNotSetUp: false, duoKeys: { read: (signal?: AbortSignal) => client.readProfileDuoKeys(target, signal) }, open } };
  await dialog.rerender(props);
  if (!rerun) await dialog.type(h.TYPED);
  if (dialog.stage() !== "Start") await dialog.press("Next");
  await settleAll();
  assert.deepEqual(open.mock.calls, inventoryState === "empty" ? [["account", "security.duo"]] : []);
  assert.equal(inventory.mock.calls.length, 1);
  assert.equal(dialog.disabled("Start live run"), true);
  if (inventoryState !== "empty") {
    assert.match(dialog.text(), /could not verify the Duo security key/u);
    assert.equal(document.querySelector("[data-run-check-fix]") === null, true);
    assert.deepEqual([planned.mock.calls, executed.mock.calls, h.closed], [[], [], []]);
    return;
  }
  await dialog.rerender({ ...props, hidden: true });
  report = h.READY;
  await dialog.rerender(props);
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Start live run"), false);
  assert.deepEqual([planned.mock.calls, executed.mock.calls, h.closed], [[], [], []]);
  if (!rerun) {
    await dialog.press("1 Input");
    assert.equal(dialog.typedInput().value, h.TYPED);
  }
});
