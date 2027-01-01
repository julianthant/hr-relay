// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import type { DashboardClient, RowStoreWriter } from "../../../src/dashboard/client/index.js";
import type { StreamRow } from "../../../src/models/dashboard/subscription.js";
import type { EditableSettingsWire } from "../../../src/models/dashboard/settings-editor.js";
import { SettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

const path = "preferences.notifications.failures";
const toggle = () => document.querySelector<HTMLInputElement>('[data-settings-path="preferences.notifications.failures"] input');
const value = (document: EditableSettingsWire) => document.sections.flatMap(section => section.leaves).find(leaf => leaf.path === path)?.settingsValue;

type PendingRead = { document: EditableSettingsWire; signal: AbortSignal };

function holdSettingsRows(store: RowStoreWriter) {
  const pending: Extract<StreamRow, { model: "settings" }>[] = [];
  let released = false;
  const writer: RowStoreWriter = {
    ...store,
    reset() {
      pending.length = 0;
      store.reset();
    },
    apply(rows, revision) {
      if (released) return store.apply(rows, revision);
      pending.push(...rows.filter(row => row.model === "settings"));
      store.apply(rows.filter(row => row.model !== "settings"), revision);
    },
  };
  function deliver({ document, signal }: PendingRead) {
    const latest = pending.at(-1);
    assert.ok(latest && latest.value.state === "available");
    assert.deepEqual(latest.value.value, document);
    assert.equal(store.settings(), undefined);
    assert.equal(toggle(), null);
    assert.equal(signal.aborted, false, "the editor is still waiting for its original read");
    released = true;
    store.apply(pending);
    assert.equal(store.settings()?.document, latest.value.value);
    assert.equal(signal.aborted, true, "applying the row supersedes the pending editor read synchronously");
    const reason: unknown = signal.reason;
    assert.ok(typeof reason === "object" && reason !== null && "name" in reason);
    assert.equal(reason.name, "AbortError");
  }
  return { writer, deliver, ready: () => pending.length > 0 };
}

function holdInitialRead(client: DashboardClient) {
  const release = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  let initial: PendingRead | undefined;
  let reads = 0;
  let active: ReturnType<typeof holdSettingsRows> | undefined;
  const observed: DashboardClient = {
    ...client,
    async editableSettings(options) {
      if (++reads !== 1) return client.editableSettings(options);
      const signal = options?.signal;
      assert.ok(signal);
      initial = { document: await client.editableSettings(options), signal };
      await release.promise;
      completed.resolve();
      return initial.document;
    },
    subscribeDay(input) {
      assert.ok(input.rows);
      const gate = holdSettingsRows(input.rows);
      active = undefined;
      return client.subscribeDay({ ...input, rows: gate.writer, onState(state) {
        active = state.state === "live" ? gate : undefined;
        input.onState(state);
      } });
    },
  };
  function deliver(read: PendingRead) {
    assert.equal(reads, 1);
    assert.ok(active && active.ready());
    active.deliver(read);
  }
  return { observed, initial: () => initial, ready: () => active?.ready() || undefined, deliver, release, completed };
}

function settingsAttempts(origin: string) {
  const attempts: unknown[] = [];
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    const route = new URL(url instanceof Request ? url.url : url);
    if (route.origin === origin && route.pathname === "/api/v1/commands") {
      assert.ok(typeof init?.body === "string");
      attempts.push(JSON.parse(init.body));
    }
    return send(url, init);
  });
  return attempts;
}

it("saves Failures once when preferences take the current stream row before the first Settings GET returns", async () => {
  const relay = await world.open();
  const held = holdInitialRead(relay.client);
  const attempts = settingsAttempts(relay.origin);
  try {
    window.history.replaceState(null, "", "/?settings=general");
    await screen.mountSurface(held.observed, createElement(DashboardApp));
    await loadLazyPages();
    const read = await relay.waitFor(held.initial, "the pending Settings GET");
    await relay.waitFor(held.ready, "the live subscription’s Settings row");
    await act(async () => held.deliver(read));
    const before = read.document;
    const control = await relay.waitFor(() => {
      const input = toggle();
      return input?.disabled === false ? input : undefined;
    }, "the enabled Failures switch");
    const next = !control.checked;
    assert.deepEqual(attempts, []);
    await act(async () => control.click());
    await relay.waitFor(() => document.body.textContent?.includes("Saved Failures") || undefined, "the confirmed Settings save");
    assert.equal(attempts.length, 1);
    const command = SettingsCommandRequestSchema.parse(attempts[0]);
    assert.equal(command.source, "settings-surface");
    assert.equal(command.target.expectedRevision, before.revision);
    assert.deepEqual(command.payload.patch, { [path]: { set: next } });
    await act(async () => {
      held.release.resolve();
      await held.completed.promise;
    });
    assert.equal(toggle()?.checked, next);
    assert.equal(toggle()?.disabled, false);
    assert.equal(attempts.length, 1);
    const stored = await relay.client.editableSettings();
    assert.equal(stored.revision, before.revision + 1);
    assert.equal(value(stored), next);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    held.release.resolve();
  }
}, 180_000);
