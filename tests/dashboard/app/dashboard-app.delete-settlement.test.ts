// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { RunCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../src/rules/commands/lifecycle-command-id.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const day = FIXTURE_DAY_WIRE;
const rowFor = (runId: string) => document.querySelector(`[data-demo-row-id="${runId}"]`);
const selection = () => {
  const params = new URLSearchParams(window.location.search);
  return [params.get("run"), params.get("section")];
};

function button(scope: ParentNode | null, label: string): HTMLButtonElement {
  const control = Array.from(scope?.querySelectorAll("button") ?? []).find(candidate =>
    candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label);
  assert.ok(control, `missing ${label}`);
  return control;
}

it.each([
  { name: "clears the selected target", group: false, switchRun: false },
  { name: "clears a selected affected descendant", group: true, switchRun: false },
  { name: "keeps a newer selection made while Delete is pending", group: false, switchRun: true },
])("confirmed Delete $name", async ({ group, switchRun }) => {
  const target = day.queueSurfaces.find(row => row.runId === (group ? FIXTURE_IDS.groupOf12 : FIXTURE_IDS.doneRun));
  assert.ok(target);
  const members = day.queueSurfaces.filter(row => row.parent?.runId === target.runId);
  const selected = group ? members[0] : target;
  assert.ok(selected);
  const affected = [...members, target];
  const action = group ? "Delete group" : "Delete run";
  const response = Promise.withResolvers<Response>();
  const requests: ReturnType<typeof RunCommandRequestSchema.parse>[] = [];
  const readbacks: string[] = [];
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/commands") {
      assert.equal(init?.method, "POST");
      assert.ok(typeof init?.body === "string");
      requests.push(RunCommandRequestSchema.parse(JSON.parse(init.body)));
      return response.promise;
    }
    const deleted = affected.find(row => path === `/api/v1/runs/${row.runId}/attempt-history`);
    if (deleted !== undefined) {
      const request = requests[0];
      assert.ok(request);
      readbacks.push(deleted.runId);
      const item = { workflowId: deleted.workflowId, itemId: deleted.itemId };
      const entry = { ...item, disposition: "deleted", runId: deleted.runId, attempt: deleted.attempt, deletedAt: request.requestedAt };
      return Response.json({ schemaVersion: 1, state: "available",
        selected: { ...entry, state: "deleted", commandId: lifecycleCommandId("operator-delete", request.commandId) },
        item, page: { limit: 25, offset: 0, totalEntries: 1, entries: [entry], nextCursor: null } });
    }
    return app.request(url, init);
  } });
  const client: DashboardClient = { ...transport, subscribeDay(input) {
    input.onDay(day); input.onState({ state: "live" }); return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", `/?day=${day.day}&run=${selected.runId}&section=logs`);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, {
    client, children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }),
  })));
  await act(async () => vi.dynamicImportSettled());

  const trigger = await vi.waitFor(() => button(rowFor(target.runId), action));
  await act(async () => trigger.click());
  assert.equal(requests.length, 0, "Delete asks before dispatch");
  const dialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]');
  await act(async () => button(dialog(), action).click());
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.type, "delete");
  assert.equal(request.source, "queue");
  assert.deepEqual(request.target, { runId: target.runId, expectedVersion: target.rowRevision });
  assert.deepEqual(selection(), [selected.runId, "logs"], "the selected run stays open while Delete is pending");

  if (switchRun) {
    const open = rowFor(FIXTURE_IDS.failedRun)?.querySelector<HTMLButtonElement>("[data-queue-open]");
    assert.ok(open);
    await act(async () => open.click());
    assert.deepEqual(selection(), [FIXTURE_IDS.failedRun, "logs"]);
  }

  await act(async () => response.resolve(Response.json({
    state: "applied", commandId: request.commandId,
    affectedTargets: affected.map(({ runId }) => ({ family: "run", runId })),
  })));
  assert.deepEqual(readbacks, affected.map(row => row.runId), "Delete reads back every affected tombstone");
  assert.deepEqual(selection(), switchRun ? [FIXTURE_IDS.failedRun, "logs"] : [null, null]);

  if (switchRun) {
    // The fixture retains the old row so its action can distinguish settled from still unconfirmed.
    await act(async () => button(rowFor(target.runId), action).click());
    assert.ok(dialog(), "confirmed Delete releases the command before the queue refresh");
    assert.equal(requests.length, 1);
  }
});
