// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { CommandExecutor, type CommandOutcome, type RetainedCommandAttempt } from "../../../src/dashboard/app/commands/command-executor.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { ERROR_CATALOG, createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../src/models/failures/error-catalog.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); window.history.replaceState(null, "", "/"); });

for (const state of ["pending", "uncertain", "confirmed", "refused", "conflict"] as const) {
  for (const currentActor of [true, false]) {
    it(`${state} recovery is ${currentActor ? "in" : "outside"} the current actor`, async () => {
      const { app } = createFixtureBff();
      const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
      const dispatch = vi.fn((input: unknown) => transport.executeCommand(input));
      const client = { ...transport, executeCommand: dispatch };
      const actorId = currentActor ? FIXTURE_BOOTSTRAP.actor.id : "other-operator";
      const request = CommandRequestSchema.parse({ family: "run", type: "cancel", commandId: "00000000-0000-4000-8000-000000000777",
        requestedAt: FIXTURE_BOOTSTRAP.serverClock.now, requestedBy: actorId, source: "dashboard",
        target: { runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion: 1 } });
      const feedback = formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_OUTCOME_UNCERTAIN", {}));
      const outcome: CommandOutcome | undefined = state === "pending" ? undefined : state === "confirmed"
        ? { kind: "confirmed", commandId: request.commandId, readback: {} }
        : { kind: state, commandId: request.commandId, feedback };
      const attempt: RetainedCommandAttempt = { request, body: JSON.stringify(request),
        scope: { actorId, client, authority: {}, dayRequest: {} }, state: state === "pending" ? "pending" : "settled",
        ...(outcome === undefined ? {} : { outcome }) };
      vi.spyOn(CommandExecutor.prototype, "retainedAttempts").mockReturnValue([attempt]);
      window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
      const host = document.createElement("div"); document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(DashboardClientProvider, { client,
          children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
        assert.equal(host.textContent?.includes("cancel not confirmed for 1 run"), currentActor && (state === "pending" || state === "uncertain"));
        assert.equal(dispatch.mock.calls.length, 0, "showing recovery never dispatches a command");
      } finally {
        await act(async () => root.unmount()); host.remove();
      }
    });
  }
}

it.each([
  { name: "a served code", code: "DASHBOARD_READ_FAILED", line: ERROR_CATALOG.DASHBOARD_READ_FAILED.text },
  { name: "unavailable workspace", code: "PROFILE_AUTHORITY_UNAVAILABLE", line: "The workspace is unavailable. Try reloading Relay. If it still won’t open, contact support." },
  { name: "ambiguous records", code: "PROFILE_MULTIPLE_PEOPLE", line: "Relay found multiple local workspace records. Ask support to check which one to open." },
  { name: "no code", code: undefined, line: "Relay did not say why. Wait a minute, then reload." },
])("a start that fails with $name shows the cause on the same line", async ({ code, line }) => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client = { ...transport, bootstrap: async () => { throw new DashboardClientError({ kind: "network", message: "down", ...(code === undefined ? {} : { code }) }); } };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
    const title = host.querySelector("[data-start-summary]")?.textContent;
    assert.equal(title, `Could not start Relay · ${line.split(". ")[0].replace(/\.$/u, "")}`);
    assert.ok(title && title.length < 90);
    assert.equal(host.querySelector('[data-start-summary][role="heading"][tabindex="0"]')?.textContent, title);
    assert.equal(host.querySelector('[role="alert"] [data-start-failure-cause]')?.textContent, `Could not start Relay · ${line}`);
    assert.ok(host.textContent?.includes("Reload"));
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});

it("announces an enabled local recovery notice without a destination on Enter", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const dispatch = vi.fn((input: unknown) => transport.executeCommand(input));
  const client = { ...transport, executeCommand: dispatch };
  const actorId = FIXTURE_BOOTSTRAP.actor.id;
  const request = CommandRequestSchema.parse({
    family: "run", type: "cancel", commandId: "00000000-0000-4000-8000-000000000777",
    requestedAt: FIXTURE_BOOTSTRAP.serverClock.now, requestedBy: actorId, source: "dashboard",
    target: { runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion: 1 },
  });
  const feedback = formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_OUTCOME_UNCERTAIN", {}));
  vi.spyOn(CommandExecutor.prototype, "retainedAttempts").mockReturnValue([{
    request, body: JSON.stringify(request), scope: { actorId, client, authority: {}, dayRequest: {} },
    state: "settled", outcome: { kind: "uncertain", commandId: request.commandId, feedback },
  }]);
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
    const bell = host.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]');
    assert(bell);
    await act(async () => bell.click());
    const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
    assert(panel);
    const row = [...panel.querySelectorAll<HTMLButtonElement>("button.notice-main")]
      .find(button => button.textContent?.includes("cancel: outcome unknown"));
    assert(row && !row.disabled);
    const status = [...panel.querySelectorAll('[role="status"]')].find(region => region.textContent === "");
    assert(status);
    assert.equal(status.textContent, "");
    const route = location.search;
    row.focus();
    const updates: MutationRecord[] = [];
    const observer = new MutationObserver(records => updates.push(...records));
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    const statuses = panel.querySelectorAll('[role="status"]').length;
    try {
      for (let activation = 1; activation <= 2; activation++) {
        await act(async () => {
          row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          row.click();
        });
        assert.equal(status.textContent, "Could not open this notification");
        assert.equal(status.closest('[inert], [aria-hidden="true"]') === null, true);
        assert.equal(document.activeElement === row, true);
        assert.equal(row.closest("li")?.dataset.unread, "true");
        assert.equal(location.search, route);
        assert.equal(dispatch.mock.calls.length, 0);
        assert.equal(status.isConnected, true);
        assert.equal(panel.querySelectorAll('[role="status"]').length, statuses);
        const additions = updates.filter(update => update.addedNodes.length > 0 || update.type === "characterData");
        assert.equal(additions.length, activation, "each refusal announces its message once");
      }
    } finally {
      observer.disconnect();
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
