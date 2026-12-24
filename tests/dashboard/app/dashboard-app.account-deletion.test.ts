// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { PublicProfileStateSchema } from "../../../src/models/profiles/public-profile.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); window.history.replaceState(null, "", "/"); });

async function mount(deletion: () => Promise<Response>) {
  const requests: { path: string; body: unknown }[] = [];
  const profileReads: (string | null)[] = [];
  let erased = false;
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    const headers = new Headers(init?.headers);
    if (path === "/api/v1/profile/state") {
      profileReads.push(headers.get("x-relay-session"));
      assert.equal(headers.has("x-relay-resume"), false);
      if (erased) return Response.json({ state: "active", profileId: "00000000-0000-4000-8000-000000000002", epoch: 2, duoState: "not-set-up" },
        { headers: { "x-relay-session": "fresh-session" } });
      return Response.json({ state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready", account: { name: "Jordan Lee", initials: "JL", timekeeper: "Jordan Lee", timekeeperInitials: "JL" } }, {
        headers: { "x-relay-session": "synthetic-session" },
      });
    }
    if (path === "/api/v1/profile/delete-account") {
      assert.equal(init?.method, "POST");
      assert.equal(headers.get("x-relay-session"), "synthetic-session");
      const body = init?.body;
      assert.ok(typeof body === "string");
      requests.push({ path, body: JSON.parse(body) as unknown });
      const reply = await deletion();
      erased = PublicProfileStateSchema.parse(await reply.clone().json()).state === "signed-out";
      return reply;
    }
    return app.request(url, init);
  } });
  const client: DashboardClient = { ...transport, subscribeDay: options => {
    options.onDay(FIXTURE_DAY_WIRE); options.onState({ state: "live" }); return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", "/?settings=account");
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, {
    workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview"),
  }) })));
  await vi.waitFor(() => assert.ok(document.querySelector('[aria-label="UCSD sign-in"]')));
  return { requests, host, profileReads };
}

function button(name: string, within: ParentNode = document): HTMLButtonElement {
  const control = [...within.querySelectorAll("button")].find(candidate => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === name);
  assert.ok(control, `missing ${name}`);
  return control;
}

it("enables the served account control and deletes only after explicit confirmation", async () => {
  const response = Promise.withResolvers<Response>();
  const { requests, profileReads } = await mount(() => response.promise);
  const trigger = button("Erase Relay data");
  assert.equal(trigger.disabled, false);
  assert.doesNotMatch(document.querySelector('[aria-label="Account"]')?.textContent ?? "", /Try again when connected/u);
  assert.deepEqual(requests, []);
  await act(async () => trigger.click());
  const cancelledDialog = document.querySelector('[role="dialog"]');
  assert.ok(cancelledDialog);
  assert.ok(cancelledDialog.textContent?.includes("Erase Relay data"));
  await act(async () => button("Cancel", cancelledDialog).click());
  assert.deepEqual(requests, []);
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  await act(async () => trigger.click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  assert.deepEqual(requests, [{ path: "/api/v1/profile/delete-account", body: { confirmed: true,
    expectedProfileId: "00000000-0000-4000-8000-000000000001", expectedEpoch: 1 } }]);
  assert.equal(button("Erasing Relay data").disabled, true);
  await vi.waitFor(() => assert.equal(document.activeElement?.textContent, "Erasing Relay data…"));
  assert.match(document.querySelector('[aria-label="Account"]')?.textContent ?? "", /Erasing Relay data…/u);
  assert.deepEqual(profileReads, [null]);
  await act(async () => response.resolve(Response.json({ state: "signed-out", signUpRequired: true })));
  await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
  assert.equal(document.querySelector(".hub-onboarding") === null, true);
  assert.equal(document.querySelector('[aria-label="Account"]') === null, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(profileReads, [null, null]);
});

it.each(["logoutIncomplete", "resumable"])("holds a signed-out deletion reply with %s across Settings navigation", async flag => {
  const { requests, profileReads } = await mount(async () => Response.json({ state: "signed-out", [flag]: true }));
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  const message = flag === "logoutIncomplete" ? "Workspace closure is incomplete. Quit Relay completely, then reopen it."
    : "Relay could not confirm data erasure. Reload Relay to check the workspace.";
  assert.deepEqual(profileReads, [null]);
  assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent, message);
  for (const name of ["General", "Account"]) {
    const link = [...document.querySelectorAll<HTMLAnchorElement>(".settings-nav-group a")].find(candidate => candidate.textContent === name);
    assert.ok(link);
    await act(async () => link.click());
  }
  assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent, message);
  const trigger = button("Erase Relay data");
  assert.equal(trigger.disabled, true);
  await act(async () => trigger.click());
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(profileReads, [null]);
});

for (const outcome of ["refused", "error", "busy", "cancelling", "lost"] as const) it(`keeps ${outcome} deletion locked and visible across Settings navigation`, async () => {
  const { requests, profileReads } = await mount(async () => {
    if (outcome === "lost") throw new Error("private transport diagnostic");
    return Response.json(outcome === "cancelling" ? { state: "cancelling", operationId: "00000000-0000-4000-8000-000000000002" }
      : outcome === "busy" ? { state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }
        : { state: outcome, code: "PROFILE_ACCOUNT_DELETION_REFUSED" });
  });
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  const message = outcome === "lost" ? "Relay could not confirm data erasure. Reload Relay to check the workspace."
    : outcome === "cancelling" ? "Data erasure is still pending. Reload Relay to check the workspace."
      : outcome === "busy" ? "Wait for Relay to finish the current operation. Reload Relay to check the workspace."
        : "Account not deleted. Quit Relay completely, then reopen it.";
  await vi.waitFor(() => assert.equal(document.activeElement?.textContent, message));
  assert.equal(button("Reload").disabled, false);
  assert.equal(document.querySelector('[aria-label="Duo security keys"] button[aria-label="Retry"]') === null, true);
  assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent, message);
  assert.equal(button("Erase Relay data").disabled, true);
  await act(async () => button("Erase Relay data").click());
  for (const name of ["General", "Account"]) {
    const link = [...document.querySelectorAll<HTMLAnchorElement>(".settings-nav-group a")].find(candidate => candidate.textContent === name);
    assert.ok(link); await act(async () => link.click());
  }
  assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent, message);
  assert.equal(button("Erase Relay data").disabled, true);
  assert.doesNotMatch(document.body.textContent ?? "", /private transport diagnostic|Set up Relay/u);
  assert.equal(requests.length, 1);
  assert.deepEqual(profileReads, [null]);
  assert.equal(document.querySelector('[aria-label="Duo security keys"] button[aria-label="Retry"]') === null, true);
});

it("names the unresolved save when it refuses a deletion", async () => {
  const { requests } = await mount(async () => Response.json({ state: "refused", code: "PROFILE_DELETION_SAVE_UNRESOLVED",
    busyCounts: { runs: 1, writes: 1, duo: 0, artifacts: 0, children: 0, commands: 0 } }, { status: 409 }));
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  await vi.waitFor(() => assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent,
    "Your account cannot be deleted while a save is unresolved."));
  assert.equal(button("Reload").disabled, false);
  assert.equal(requests.length, 1);
});

it.each(["PROFILE_DELETION_SAVE_UNRESOLVED", "PROFILE_LOGOUT_BLOCKED"])("names the run whose Mark as failed record is damaged when %s refuses a deletion", async code => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const { requests } = await mount(async () => Response.json({ state: "refused", code, unreadableWriteRunId: runId }, { status: 409 }));
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  await vi.waitFor(() => assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent,
    `Could not delete your account: the Mark as failed record for run ${runId} is damaged.`));
  assert.equal(requests.length, 1);
});

it.each([
  { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" },
  { state: "refused", code: "PROFILE_ACCOUNT_DELETION_REFUSED" },
  { state: "error", code: "RUNTIME_CUSTODY_UNCERTAIN" },
  { state: "cancelling", operationId: "00000000-0000-4000-8000-000000000002" },
])("says a recorded deletion finishes at the next start after %o", async reply => {
  const { requests } = await mount(async () => Response.json({ ...reply, deletionRecorded: true }));
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  await vi.waitFor(() => assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent,
    "Relay tries to finish the deletion at the next start. Quit Relay completely, then reopen it."));
  assert.equal(button("Erase Relay data").disabled, true);
  assert.equal(requests.length, 1);
});

it.each(["PROFILE_ACCOUNT_DELETION_REFUSED", "RUNTIME_CUSTODY_UNCERTAIN"])("does not say that the account was kept after %s when the request is unknown", async code => {
  await mount(async () => Response.json({ state: "error", code, deletionRecorded: "unknown" }));
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  await vi.waitFor(() => assert.equal(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent,
    "Relay could not finish or confirm the account deletion. Quit Relay completely, then reopen it."));
});

it.each(["stay", "move"])("preserves keyboard focus on %s when an erase reply arrives later", async movement => {
  const reply = Promise.withResolvers<Response>();
  const { requests, profileReads } = await mount(() => reply.promise);
  await act(async () => button("Erase Relay data").click());
  const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
  await act(async () => button("Erase Relay data", dialog).click());
  await vi.waitFor(() => assert.equal(document.activeElement?.textContent, "Erasing Relay data…"));
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
  assert.ok(search);
  const status = document.activeElement;
  if (movement === "move") search.focus();
  await act(async () => reply.reject(new TypeError("private transport diagnostic")));
  assert.equal(document.activeElement === (movement === "move" ? search : status), true);
  assert.match(document.querySelector('[aria-label="Account"] [role="alert"]')?.textContent ?? "", /could not confirm data erasure/u);
  assert.equal(button("Erase Relay data").disabled, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(profileReads, [null]);
});
