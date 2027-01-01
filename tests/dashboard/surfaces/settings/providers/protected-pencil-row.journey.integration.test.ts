// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Fragment, useEffect, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { dropKeptResults } from "../../../../../src/dashboard/state/async-resource.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext, useDashboardClient } from "../../../../../src/dashboard/state/client-context-model.js";
import { createPersonPreferences, type PersonPreferencesOwner } from "../../../../../src/dashboard/state/person-preferences-model.js";
import { protectedReadbackConfirms } from "../../../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import type { ProfileDetailsChangeResult } from "../../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import { SettingsPage, type SettingsPageProps } from "../../../../../src/dashboard/surfaces/settings/settings.js";
import { useRoute } from "../../../../../src/dashboard/app/navigation/route-history-model.js";
import { routeWithoutTakeovers } from "../../../../../src/dashboard/app/navigation/url-state.js";
import { CommandResultSchema, ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { useWorkspaceCatalog } from "../../../../../src/dashboard/app/workspace-catalog-model.js";
import { usePreferenceConnection, useWorkspaceScope, type WorkspaceScope } from "../../../../../src/dashboard/app/workspace-command-scope-model.js";
import { useWorkspaceDay, type WorkspaceDay } from "../../../../../src/dashboard/app/workspace-day-model.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../../support/helpers/dashboard/mock-world/workflow-composition.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const username = "synthetic-attended";
const pencil = (field: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="Edit UCSD ${field}"]`);
const visible = () => document.body.textContent?.includes(username) === true;
const input = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');

async function owner() {
  const { client, origin, stored } = await world.open();
  const session = await client.readProfileSession();
  assert.ok(session.state === "active");
  const boot = await client.bootstrap();
  const before = (await client.editableSettings()).protectedSettings;
  assert.ok(before.state === "available" && before.entries.ucpathUserId?.value !== username);
  return { client, origin, profileId: session.profileId, epoch: session.epoch, boot, before, stored };
}

function holdSave(origin: string, { hold = 2, fail }: { hold?: number; fail?: number } = {}) {
  const refresh = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const send = globalThis.fetch;
  let attempts = 0;
  let reads = 0;
  let refreshSignal: AbortSignal | undefined;
  let receipt: { request: ReturnType<typeof ProtectedSettingsCommandRequestSchema.parse>; result: ReturnType<typeof CommandResultSchema.parse> } | undefined;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const route = new URL(url instanceof Request ? url.url : url);
    if (route.pathname === "/api/v1/commands") {
      attempts += 1;
      assert.ok(route.origin === origin && typeof init?.body === "string");
      const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
      const response = await send(url, init);
      const result = CommandResultSchema.parse(await response.clone().json());
      receipt = { request, result };
      await reply.promise;
      return response;
    }
    if (route.origin === origin && route.pathname === "/api/v1/settings/editable") {
      reads += 1;
      if (reads === fail) return Response.json({});
      if (reads === hold) {
        assert.ok(init?.signal);
        refreshSignal = init.signal;
        await refresh.promise;
      }
    }
    return send(url, init);
  });
  return { refresh, reply, attempts: () => attempts, reads: () => reads, receipt: () => receipt, signal: () => refreshSignal };
}

function ConnectPreferences({ preferences, scope, day }: { preferences: PersonPreferencesOwner; scope: WorkspaceScope; day: WorkspaceDay }) {
  usePreferenceConnection(preferences, scope, day, () => "");
  return null;
}

function ConnectFallbackPreferences({ preferences, scope }: { preferences: PersonPreferencesOwner; scope: WorkspaceScope }) {
  const { client, epoch, scope: executionScope, executor } = scope;
  const now = scope.binding.authority.now;
  useEffect(() => {
    const binding = { scope: executionScope, executor, authority: { epoch, now } };
    return preferences.connect(client, binding, () => binding, () => undefined);
  }, [preferences, client, epoch, executionScope, executor, now]);
  return null;
}

function SettingsWorkspace({ boot, profileId, profileEpoch, preferences, fallback, children }: {
  boot: Awaited<ReturnType<typeof owner>>["boot"];
  profileId: string;
  profileEpoch: number;
  preferences?: PersonPreferencesOwner;
  fallback: boolean;
  children: ReactNode;
}) {
  const client = useDashboardClient();
  const epoch = useMemo(() => Object.freeze({ client, bootstrap: boot, profileTarget: { profileId, epoch: profileEpoch } }), [client, boot, profileId, profileEpoch]);
  const route = { start: false };
  const catalog = useWorkspaceCatalog(boot, () => ({ ...MOCK_WORKFLOW_COMPOSITION([]), servedDay: false }));
  const dayView = useWorkspaceDay(epoch, route, catalog);
  const scope = useWorkspaceScope({ actorId: boot.actor.id, dayView, toast: () => "",
    authority: { epoch, catalog: catalog.workflowCatalog, profileTarget: epoch.profileTarget, route, workflowId: "" } });
  const connection = preferences === undefined ? null : fallback
    ? createElement(ConnectFallbackPreferences, { preferences, scope })
    : createElement(ConnectPreferences, { preferences, scope, day: dayView });
  return createElement(DashboardCommandBindingProvider, { binding: scope.binding,
    children: createElement(Fragment, null, connection, children) });
}

function RoutedAccount({ profile }: Pick<SettingsPageProps, "profile">) {
  const [route, setRoute] = useRoute({ current: undefined });
  if (!route.settings) return createElement("button", { onClick: () => setRoute({ ...route, settings: "account" }) }, "Open Account");
  return createElement(SettingsPage, { profile, navigation: {
    section: route.settings, onClose: () => setRoute(routeWithoutTakeovers(route)),
    onSection: settings => setRoute({ ...route, settings }),
  } });
}

function accountMount(workspace?: "streamed" | "fallback" | "routed") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = async ({ client, boot, profileId, epoch }: Awaited<ReturnType<typeof owner>>, access: "installed" | "unavailable", open = true, preferences?: PersonPreferencesOwner) => {
    const actorId = boot.actor.id;
    const profile = { actorId, profileName: "Synthetic Operator", descriptorFingerprint: boot.descriptorHash,
      accountPage: { values: {}, details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" } satisfies ProfileDetailsChangeResult) } };
    const page = !open ? null : workspace === "routed" ? createElement(RoutedAccount, { profile }) : createElement(SettingsPage, {
      profile, navigation: { section: "account", onClose: () => undefined, onSection: () => undefined },
    });
    const children = createElement(DashboardAccessContext, { value: access }, page);
    const binding = workspace ? createElement(SettingsWorkspace, { boot, profileId, profileEpoch: epoch, preferences, fallback: workspace !== "streamed", children })
      : createElement(FixtureCommandBinding, { actorId, nowIso: boot.serverClock.now, children });
    await act(async () => root.render(createElement(ToastProvider, { children: createElement(DashboardClientProvider, { client, children: binding }) })));
  };
  const dispose = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { render, dispose };
}

async function ready() {
  await vi.waitFor(async () => {
    await act(async () => undefined);
    assert.ok(pencil("username")?.disabled === false && pencil("password")?.disabled === false);
  }, { timeout: 30_000 });
}

async function press(label: string) {
  const button = [...document.querySelectorAll("button")].find(item => item.getAttribute("aria-label") === label || item.textContent === label);
  assert.ok(button && !button.disabled);
  await act(async () => button.click());
}

function assertPencilsLocked() {
  assert.ok(pencil("username")?.disabled && pencil("password")?.disabled);
}

function assertCredentialsLoading() {
  assert.ok(document.querySelector('[data-settings-loading="credentials"]'));
  assert.equal(pencil("username"), null);
  assert.equal(pencil("password"), null);
}

async function assertNoSettingsWrites(current: Awaited<ReturnType<typeof owner>>, held: ReturnType<typeof holdSave>) {
  assert.equal(held.attempts(), 0);
  assert.deepEqual((await current.client.editableSettings()).protectedSettings, current.before);
  assert.equal(current.stored.writeIntents(), 0);
  assert.deepEqual(current.stored.writeAttempts(), []);
}

function windowVisibility() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  return { show, restore: () => visibility.mockRestore() };
}

it.each(["preferences leave", "Account leaves", "only the stream remains"] as const)("keeps the first shared editor read only for live readers when %s", async departure => {
  const current = await owner();
  const held = holdSave(current.origin, { hold: 1 });
  const preferences = createPersonPreferences("person");
  const streamed = departure === "only the stream remains";
  const screen = accountMount(streamed ? "streamed" : "fallback");
  const accountFirst = departure !== "preferences leave";
  try {
    await screen.render(current, "installed", accountFirst, accountFirst ? undefined : preferences);
    assert.equal(held.reads(), 1);
    await screen.render(current, "installed", true, preferences);
    assertCredentialsLoading();
    assert.equal(preferences.snapshot().state, "loading");
    assert.equal(held.reads(), 1);
    await screen.render(current, "installed", !accountFirst, accountFirst ? preferences : undefined);
    assert.equal(held.signal()?.aborted, streamed);
    await act(async () => held.refresh.resolve());
    if (!accountFirst) await ready();
    else {
      assert.equal(pencil("username"), null);
      if (streamed) assert.equal(preferences.snapshot().state, "loading");
      else await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    }
    assert.equal(held.reads(), 1);
    await assertNoSettingsWrites(current, held);
  } finally {
    held.refresh.resolve();
    await screen.dispose();
  }
}, 180_000);

it("lets preferences finish a hidden Account retry after a failed reset and Account closure", async () => {
  const current = await owner();
  const held = holdSave(current.origin, { hold: 3, fail: 2 });
  const preferences = createPersonPreferences("person");
  const screen = accountMount("fallback");
  const { show, restore } = windowVisibility();
  try {
    await screen.render(current, "installed");
    await ready();
    await act(async () => dropKeptResults(current.client));
    await vi.waitFor(() => assert.match(document.body.textContent ?? "", /Could not load credentials/u), { timeout: 30_000 });
    assert.equal(held.reads(), 2);
    await show("hidden");
    await press("Retry");
    assert.equal(held.reads(), 3);
    await screen.render(current, "installed", true, preferences);
    await show("visible");
    assert.equal(preferences.snapshot().state, "loading");
    await screen.render(current, "installed", false, preferences);
    assert.equal(held.signal()?.aborted, false);
    await act(async () => held.refresh.resolve());
    await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    assert.equal(held.reads(), 3);
    assert.equal(pencil("username"), null);
    await assertNoSettingsWrites(current, held);
  } finally {
    restore();
    held.refresh.resolve();
    await screen.dispose();
  }
}, 180_000);

it.each(["Account first", "preferences first"] as const)("defers hidden Account reset reads until return and drops the read when Account closes (%s)", async order => {
  const current = await owner();
  const held = holdSave(current.origin);
  const preferences = createPersonPreferences("person");
  const screen = accountMount("streamed");
  const { show, restore } = windowVisibility();
  const reset = () => act(async () => dropKeptResults(current.client));
  try {
    if (order === "preferences first") {
      await screen.render(current, "installed", false, preferences);
      assert.equal(preferences.snapshot().state, "loading");
      assert.equal(held.reads(), 0);
    } else {
      await screen.render(current, "installed");
      await ready();
      assert.equal(held.reads(), 1);
    }
    await screen.render(current, "installed", true, preferences);
    await ready();
    const firstPreferences = preferences.snapshot();
    assert.equal(firstPreferences.state, "ready");
    assert.equal(held.reads(), 1);
    await show("hidden");
    await reset();
    assertCredentialsLoading();
    await reset();
    assert.equal(held.reads(), 1);
    await show("visible");
    assert.equal(held.reads(), 2);
    assertCredentialsLoading();
    await act(async () => held.refresh.resolve());
    await ready();
    assert.equal(preferences.snapshot().state, "ready");
    assert.notEqual(preferences.snapshot(), firstPreferences);

    await show("hidden");
    await reset();
    assertCredentialsLoading();
    await screen.render(current, "installed", false, preferences);
    await show("visible");
    assert.equal(held.reads(), 2);
    assert.equal(pencil("username"), null);
    await assertNoSettingsWrites(current, held);
  } finally {
    restore();
    held.refresh.resolve();
    await screen.dispose();
  }
}, 180_000);

it.each(["visible", "hidden"] as const)("refreshes preferences without day rows or Account after a %s reset", async state => {
  const current = await owner();
  const held = holdSave(current.origin);
  const preferences = createPersonPreferences("person");
  const screen = accountMount("fallback");
  const { show, restore } = windowVisibility();
  try {
    await screen.render(current, "installed", false, preferences);
    await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    const initial = preferences.snapshot();
    assert.equal(held.reads(), 1);
    await show(state);
    await act(async () => dropKeptResults(current.client));
    assert.equal(preferences.snapshot().state, "loading");
    assert.equal(held.reads(), state === "visible" ? 2 : 1);
    assert.equal(await preferences.change({ "preferences.animations": { set: false } }), false);
    if (state === "hidden") {
      await act(async () => dropKeptResults(current.client));
      assert.equal(held.reads(), 1);
      await show("visible");
    }
    assert.equal(held.reads(), 2);
    await act(async () => held.refresh.resolve());
    await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    assert.notEqual(preferences.snapshot(), initial);

    await show("hidden");
    await act(async () => dropKeptResults(current.client));
    await screen.render(current, "installed", false);
    await show("visible");
    assert.equal(held.reads(), 2);
    assert.equal(pencil("username"), null);
    await assertNoSettingsWrites(current, held);
  } finally {
    restore();
    held.refresh.resolve();
    await screen.dispose();
  }
}, 180_000);

it("shares the no-row reset read and lets preferences finish it after Account closes", async () => {
  const current = await owner();
  const held = holdSave(current.origin);
  const preferences = createPersonPreferences("person");
  const screen = accountMount("fallback");
  const { show, restore } = windowVisibility();
  try {
    await screen.render(current, "installed");
    await ready();
    await screen.render(current, "installed", true, preferences);
    assert.equal(preferences.snapshot().state, "ready");
    assert.equal(held.reads(), 1);
    await show("hidden");
    await act(async () => dropKeptResults(current.client));
    assert.equal(held.reads(), 1);
    await show("visible");
    assert.equal(held.reads(), 2);
    assert.equal(preferences.snapshot().state, "loading");
    assert.ok(document.querySelector('[data-settings-loading="credentials"]'));
    await screen.render(current, "installed", false, preferences);
    await act(async () => held.refresh.resolve());
    await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    assert.equal(held.reads(), 2);
    assert.equal(pencil("username"), null);
    assert.equal(held.attempts(), 0);
    assert.deepEqual(current.stored.writeAttempts(), []);
  } finally {
    restore();
    held.refresh.resolve();
    await screen.dispose();
  }
}, 180_000);

it.each(["Account remains", "both leave"] as const)("reopens hidden Account and handles a preferences disconnect during the reset read (%s)", async visit => {
  const current = await owner();
  const held = holdSave(current.origin);
  const preferences = createPersonPreferences("person");
  const screen = accountMount("routed");
  const { show, restore } = windowVisibility();
  const state: unknown = window.history.state;
  const href = window.location.href;
  const close = async () => {
    await press("Back to app, Close settings");
    assert.equal(window.location.search, "");
    assert.equal(pencil("username"), null);
  };
  try {
    window.history.replaceState(null, "", "/?settings=account");
    await screen.render(current, "installed", false, preferences);
    await vi.waitFor(() => assert.equal(preferences.snapshot().state, "ready"), { timeout: 30_000 });
    await show("hidden");
    await act(async () => dropKeptResults(current.client));
    await screen.render(current, "installed", true, preferences);
    assertCredentialsLoading();
    await close();
    await press("Open Account");
    assert.equal(window.location.search, "?settings=account");
    assertCredentialsLoading();
    assert.equal(held.reads(), 1);
    await show("visible");
    assert.equal(held.reads(), 2);
    assert.equal(preferences.snapshot().state, "loading");
    await screen.render(current, "installed");
    assert.equal(held.signal()?.aborted, false);
    assertCredentialsLoading();
    assert.equal(held.reads(), 2);
    if (visit === "both leave") {
      await close();
      assert.equal(held.signal()?.aborted, true);
    }
    await act(async () => held.refresh.resolve());
    if (visit === "Account remains") await ready();
    else assert.equal(pencil("username"), null);
    assert.equal(held.reads(), 2);
    await assertNoSettingsWrites(current, held);
  } finally {
    restore();
    held.refresh.resolve();
    await screen.dispose();
    window.history.replaceState(state, "", href);
  }
}, 180_000);

async function saveUsername() {
  await press("Edit UCSD username");
  const field = input();
  assert.ok(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, username);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Save");
}

async function assertReplacementProfile(screen: ReturnType<typeof accountMount>, next: Awaited<ReturnType<typeof owner>>) {
  await screen.render(next, "installed");
  assert.ok(!visible());
  await ready();
  assert.ok(!visible());
  await press("Edit UCSD username");
  const replacement = input();
  assert.ok(replacement && replacement.value === (next.before.entries.ucpathUserId?.value ?? "") && replacement.value !== username);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await press("Cancel");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2400);
  });
  vi.useRealTimers();
  const unchanged = (await next.client.editableSettings()).protectedSettings;
  assert.ok(unchanged.state === "available" && unchanged.readback.revision === next.before.readback.revision);
}

it("settles one served Account Save across restored access and isolates the replacement profile", async () => {
  const first = await owner();
  const next = await owner();
  assert.ok(first.profileId !== next.profileId && first.boot.actor.id === next.boot.actor.id);
  const held = holdSave(first.origin);
  const screen = accountMount();
  try {
    await screen.render(first, "installed");
    await ready();
    await screen.render(first, "installed", false);
    await screen.render(first, "installed");
    assert.equal(held.reads(), 2);
    await saveUsername();
    assert.ok(visible());
    assertPencilsLocked();
    assert.equal(held.attempts(), 0);
    await act(async () => held.refresh.resolve());
    await vi.waitFor(() => assert.ok(held.receipt()), { timeout: 30_000 });
    const receipt = held.receipt();
    assert.ok(receipt && receipt.result.state === "applied" && receipt.result.commandId === receipt.request.commandId);
    assert.deepEqual(Object.keys(receipt.request.payload.entries), ["ucpathUserId"]);
    assert.equal(held.attempts(), 1);
    await screen.render(first, "unavailable");
    assert.ok(!visible() && !input());
    await screen.render(first, "installed");
    assert.ok(!visible());
    assertPencilsLocked();
    await act(async () => held.reply.resolve());
    await ready();
    assert.ok(visible());
    const saved = await first.client.editableSettings();
    assert.ok(protectedReadbackConfirms(receipt.request, receipt.result, saved));
    assert.ok(saved.protectedSettings.state === "available" && saved.protectedSettings.entries.ucpathUserId?.value === username);
    assert.equal(saved.protectedSettings.readback.revision, first.before.readback.revision + 1);
    assert.ok(saved.protectedSettings.entries.ucpathPassword?.valueId === first.before.entries.ucpathPassword?.valueId);
    await assertReplacementProfile(screen, next);
    assert.equal(held.attempts(), 1);
  } finally {
    vi.useRealTimers();
    held.refresh.resolve();
    held.reply.resolve();
    await screen.dispose();
  }
}, 180_000);

function loseAccountReply(origin: string, competing: boolean) {
  const send = globalThis.fetch;
  const gates = new Map([2, 4, 6].map(index => [index, Promise.withResolvers<void>()] as const));
  let reads = 0;
  let writes = 0;
  let applied = false;
  const signals = new Map<number, AbortSignal>();
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const route = new URL(url instanceof Request ? url.url : url);
    if (route.pathname === "/api/v1/commands") {
      writes++;
      assert.equal(route.origin, origin);
      assert.ok(typeof init?.body === "string");
      const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
      const command = competing ? { ...request, commandId: crypto.randomUUID(), payload: { ...request.payload, writeId: crypto.randomUUID() } } : request;
      const result = CommandResultSchema.parse(await (await send(url, { ...init, body: JSON.stringify(command) })).json());
      assert.equal(result.commandId, command.commandId);
      assert.equal(result.commandId !== request.commandId, competing);
      applied = result.state === "applied";
      throw new Error("lost synthetic command reply");
    }
    if (route.origin !== origin || route.pathname !== "/api/v1/settings/editable") return send(url, init);
    const response = await send(url, init);
    reads += 1;
    const gate = gates.get(reads);
    if (gate) {
      assert.ok(init?.signal);
      signals.set(reads, init.signal);
      await gate.promise;
    }
    return response;
  });
  return { reads: () => reads, writes: () => writes, applied: () => applied, gates, signals };
}

async function assertStoredUsername(first: Awaited<ReturnType<typeof owner>>, held: ReturnType<typeof loseAccountReply>) {
  const stored = (await first.client.editableSettings()).protectedSettings;
  assert.ok(stored.state === "available" && stored.entries.ucpathUserId?.value === username);
  assert.equal(stored.readback.revision, first.before.readback.revision + 1);
  assert.equal(held.writes(), 1);
}

it.each([false, true])("keeps a lost Account save private and locked across profiles with an identical competing write %s", async competing => {
  const first = await owner();
  const other = await owner();
  assert.ok(first.profileId !== other.profileId && first.boot.actor.id === other.boot.actor.id);
  const held = loseAccountReply(first.origin, competing);
  const screen = accountMount("streamed");
  const waitReads = async (count: number) => vi.waitFor(async () => {
    await act(async () => undefined);
    assert.equal(held.reads(), count);
  }, { timeout: 30_000 });
  const hidden = () => {
    assertPencilsLocked();
    assert.ok(!visible() && !input());
    assert.ok(![...document.querySelectorAll("input")].some(field => field.value.includes(username)));
    assert.equal(held.writes(), 1);
  };
  try {
    await screen.render(first, "installed");
    await ready();
    await saveUsername();
    await waitReads(2);
    assert.ok(held.applied());
    await screen.render(other, "installed");
    await vi.waitFor(() => assertPencilsLocked(), { timeout: 30_000 });
    hidden();
    await act(async () => held.gates.get(2)?.resolve());
    await screen.render(other, "installed", false);
    await screen.render(other, "installed");
    await vi.waitFor(() => assertPencilsLocked(), { timeout: 30_000 });
    hidden();
    await screen.render({ ...first, boot: await first.client.bootstrap() }, "installed");
    await waitReads(4);
    assertPencilsLocked();
    await screen.render(other, "installed");
    assert.equal(held.signals.get(4)?.aborted, true);
    await act(async () => held.gates.get(4)?.resolve());
    await vi.waitFor(() => assertPencilsLocked(), { timeout: 30_000 });
    hidden();
    await screen.render({ ...first, boot: await first.client.bootstrap() }, "installed");
    await waitReads(6);
    assertPencilsLocked();
    await act(async () => held.gates.get(6)?.resolve());
    assertPencilsLocked();
    assert.ok(visible());
    await assertStoredUsername(first, held);
  } finally {
    for (const gate of held.gates.values()) gate.resolve();
    await screen.dispose();
  }
}, 180_000);
