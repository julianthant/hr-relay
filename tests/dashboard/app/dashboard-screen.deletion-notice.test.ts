// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(() => { window.history.replaceState(null, "", "/"); });

const noticeId = "00000000-0000-4000-8000-000000000003";
const sentence = "Account not deleted: disk full.", detail = "Sign in to the Assistant again. ChatGPT settings may list Relay.";

async function mount(dismiss: () => Response) {
  const { app } = createFixtureBff(), dismissals: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/profile/state") return Response.json({ state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready",
      deletionNotice: { noticeId, reason: "storage-full", assistant: "unconfirmed" } }, { headers: { "x-relay-session": "synthetic-session" } });
    if (path !== "/api/v1/profile/account/deletion-notice/dismiss") return app.request(url, init);
    assert.equal(init?.method, "POST");
    assert.ok(typeof init.body === "string");
    dismissals.push(JSON.parse(init.body));
    return dismiss();
  } });
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
  return { host, dismissals };
}

const alertWith = (host: HTMLElement, text: string) => [...host.querySelectorAll('[role="alert"]')].find(alert => alert.textContent?.includes(text));

async function dismissNotice(host: HTMLElement) {
  await vi.waitFor(() => assert.ok(alertWith(host, sentence)));
  const button = alertWith(host, sentence)?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
  assert.ok(button);
  await act(async () => button.click());
}

it("shows why the deletion did not finish until the operator dismisses it", async () => {
  const { host, dismissals } = await mount(() => Response.json({ noticeId }));
  await vi.waitFor(() => assert.ok(alertWith(host, sentence)));
  assert.ok(alertWith(host, sentence)?.textContent?.includes(detail));
  assert.deepEqual(dismissals, []);
  await dismissNotice(host);
  await vi.waitFor(() => assert.equal(alertWith(host, sentence) === undefined, true));
  assert.deepEqual(dismissals, [{ noticeId }]);
});

it("keeps the notice and says so when dismissing it fails", async () => {
  const { host, dismissals } = await mount(() => Response.json({ state: "error", code: "RUNTIME_CUSTODY_UNCERTAIN" }, { status: 500 }));
  await dismissNotice(host);
  await vi.waitFor(() => assert.ok(alertWith(host, "Relay couldn\u2019t dismiss the notice.")));
  assert.ok(alertWith(host, "Relay couldn\u2019t dismiss the notice.")?.textContent?.includes("Try again."));
  assert.ok(alertWith(host, sentence));
  assert.deepEqual(dismissals, [{ noticeId }]);
});
