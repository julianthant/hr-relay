// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { setupScreen } from "../../../src/dashboard/app/workspace-signals-model.js";
import { firstDuoIdle, firstDuoReplies } from "../../support/fixtures/dashboard/first-duo-ceremony.js";
import { settingsStoryServer, type SettingsCredentials } from "../../support/fixtures/dashboard/settings-story-fixtures.js";
import { active, dashboardServer, start } from "./startup/startup-harness.js";
const operationId = "00000000-0000-4000-8000-000000000003";
const ready = { state: "duo-reenrol", profileId: active.profileId, operationId, step: "ready", browser: { state: "open", generation: 1 },
  methods: { key: { state: "complete", operatorConfirmed: true, ceremonyObserved: true, portalAccepted: false, exactCredentialRequestObserved: false } } } as const;
const button = (label: string) => {
  const control = [...document.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
  assert.ok(control, label);
  return control;
};
const click = (label: string) => act(async () => button(label).click());
async function mount(credentials: SettingsCredentials, outcome = "commit", at = "/?settings=account") {
  const story = settingsStoryServer({ credentials, save: outcome === "reject" ? "rejected" : "applied" });
  const fallback = dashboardServer();
  const duo = firstDuoReplies(outcome, active, ready);
  const reveal = Promise.withResolvers<void>();
  let reads = 0;
  const settings = async () => {
    if (duo.closed() && outcome.startsWith("delayed")) await reveal.promise;
    const response = await story.fetchImpl("http://fixture.test/api/v1/settings/editable");
    if (++reads === 1) return response;
    if (outcome === "unreadable") return Response.json({ state: "refused" }, { status: 403 });
    if (outcome !== "stale") return response;
    const doc = await story.client.editableSettings();
    const store = doc.protectedSettings;
    assert.equal(store.state, "available");
    return Response.json({ ...doc, protectedSettings: { ...store, readback: { ...store.readback, revision: store.readback.revision + 1 } } });
  };
  const app = await start({ "/api/v1/profile/state": duo.state, "/api/v1/settings/editable": settings }, async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/commands") return story.fetchImpl(url, init);
    if (path === "/api/v1/profile/account/duo-keys") return duo.keys();
    if (path.includes("/duo/reenrol/")) return duo.reenrol(path, init);
    return fallback(url, init);
  }, at);
  await act(async () => setupScreen.preload());
  return { ...app, calls: duo.calls, story, late: duo.late, reveal };
}
it.each(["cancel", "commit", "cancel-back"])("keeps the launch workspace mounted during first Duo %s", async outcome => {
  const back = outcome === "cancel-back";
  const app = await mount("saved", back ? "cancel" : outcome, "/?start=1&settings=" + (back ? "general" : "account") + "&settingsFrom=run");
  try {
    if (back) {
      const account = await vi.waitFor(() => {
        const link = app.host.querySelector<HTMLAnchorElement>('nav[aria-label="Settings sections"] a[href="?settings=account"]');
        assert.ok(link);
        return link;
      });
      await act(async () => account.click());
    }
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    const workspace = app.host.querySelector(".dashboard-shell");
    assert.ok(workspace);
    await click("Set up Duo");
    assert.ok(app.host.querySelector(".hub-duo-setup"));
    assert.equal(workspace.isConnected, true);
    if (back) {
      const popped = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
      await act(async () => {
        window.history.back();
        await popped;
      });
      await vi.waitFor(() => assert.equal(new URLSearchParams(location.search).get("settings"), "account"));
    }
    await click(outcome === "commit" ? "Use this key" : "Cancel setup");
    await vi.waitFor(() => assert.ok(button(outcome === "commit" ? "Rename Test key" : "Set up Duo")));
    assert.ok(app.host.querySelector(".dashboard-shell") === workspace);
    await click("Back to app, Close settings");
    await vi.waitFor(() => assert.ok(document.querySelector(".launch-dialog")));
    assert.equal(app.calls.length, 2);
    assert.equal(app.paths.includes("/api/v1/commands"), false);
  } finally {
    await app.stop();
  }
});
it.each(["open", "refused", "lost"])("opens the first Duo browser explicitly and settles Open Duo from its %s reply", async outcome => {
  const app = await mount("saved", `ceremony-${outcome}`);
  const alert = () => app.host.querySelector(".hub-duo-setup main [role=alert]")?.textContent;
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const prefix = "/api/v1/profile/duo/reenrol/";
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await click("Set up Duo");
    await poll();
    assert.deepEqual(app.paths.filter(path => path.startsWith(prefix)), [prefix + "begin", prefix + "read"]);
    assert.match(alert() ?? "", /setup browser was closed/u);
    for (const name of ["Open Duo", "Add this device", "Use this key"]) assert.equal(button(name).disabled, true);
    await click("Reopen");
    await click("Open Duo");
    await poll();
    assert.match(app.host.querySelector("main [role=status]")?.textContent ?? "", /Opening Duo…/u);
    await act(async () => {
      if (outcome === "lost") app.late.reject(new TypeError("lost portal reply"));
      else app.late.resolve(outcome === "refused" ? Response.json({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }, { status: 409 })
        : Response.json(firstDuoIdle(ready)));
    });
    await poll();
    assert.equal(app.paths.filter(path => path === prefix + "read").length, 3);
    assert.deepEqual(app.calls, [["begin", {}], ["reopen", { operationId, generation: 0 }], ["portal", { operationId }]]);
    assert.equal(button("Open Duo").disabled, false);
    assert.equal([...app.host.querySelectorAll("button")].some(node => node.textContent === "Reopen"), false);
    if (outcome !== "open") {
      assert.equal(alert(), outcome === "refused" ? "Could not open Duo, wait for Relay to finish"
        : "Check the setup browser before opening Duo again");
      assert.equal(button("Use this key").disabled, true);
      return;
    }
    assert.equal(alert(), undefined);
    await click("Add this device");
    assert.equal(app.host.querySelector(".method-status")?.textContent, "Waiting for Duo");
    assert.equal(button("Use this key").disabled, true);
    await poll();
    assert.deepEqual([app.host.querySelector(".method-status")?.textContent, button("Use this key").disabled], ["Added", false]);
    assert.deepEqual(app.calls.at(-1), ["start", { operationId, method: "key" }]);
  } finally {
    vi.useRealTimers();
    await app.stop();
  }
});
it.each(["commit", "cancel", "refused", "changed", "lost", "epoch"])("binds first Duo setup to the served operation through %s", async outcome => {
  const app = await mount("saved", outcome);
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    assert.equal(document.querySelector('[aria-label="Personal details"]') === null, true);
    button("Set up Duo").focus();
    assert.equal(document.activeElement === button("Set up Duo"), true);
    await click("Set up Duo");
    assert.equal(document.activeElement?.textContent, "Set up Duo");
    assert.deepEqual(app.calls, [["begin", {}]]);
    assert.equal(app.host.querySelector(".hub-duo-setup .heading p")?.textContent, "Select Use this key to finish");
    const cancel = outcome === "cancel";
    await click(cancel ? "Cancel setup" : "Use this key");
    assert.deepEqual(app.calls, [["begin", {}], [cancel ? "cancel" : "commit", { operationId }]]);
    if (outcome !== "commit" && !cancel) {
      if (outcome !== "changed") assert.equal(button("Use this key").disabled, true);
      assert.ok(app.host.querySelector(".hub-duo-setup"));
      assert.match(app.host.textContent ?? "", outcome === "changed" ? /Cancel setup, check/ : /Duo setup uncertain, reload to check Account|restart Relay/);
    } else {
      await vi.waitFor(() => assert.ok(button(cancel ? "Set up Duo" : "Rename Test key")));
      assert.equal(document.activeElement?.getAttribute("data-settings-path"), "security.duo");
      assert.ok(app.paths.includes("/api/v1/profile/account/duo-keys"));
      assert.equal(app.paths.filter(path => path.endsWith("/profile/state")).length, 2);
    }
  } finally {
    await app.stop();
  }
});
it.each([
  ["commit", "malformed-readback", "Use this key", "Duo setup"],
  ["cancel", "interrupted-malformed-readback", "Cancel setup", "Cancellation"],
])("holds first Duo %s after malformed workspace readback and sends no retry", async (action, outcome, control, subject) => {
  const app = await mount("saved", outcome);
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await click("Set up Duo");
    await click(control);
    const alert = app.host.querySelector(".hub-duo-setup [role=alert]");
    assert.equal(alert?.textContent, subject === "Cancellation" ? "Could not confirm the cancellation" : "Duo setup uncertain, reload to check Account");
    if (action === "cancel") assert.equal(document.activeElement === alert?.firstElementChild, true);
    assert.equal(button("Cancel setup").disabled, true);
    assert.equal(button(control).disabled, true);
    await click(control);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    assert.deepEqual(app.calls, [["begin", {}], [action, { operationId }]]);
    assert.equal(app.paths.some(path => path.endsWith("/duo/reenrol/read")), false);
    assert.equal(app.paths.filter(path => path.endsWith("/profile/state")).length, 2);
  } finally {
    vi.useRealTimers();
    await app.stop();
  }
});
it.each(["commit", "cancel", "move"])("restores Duo focus only after the inert workspace opens on %s", async outcome => {
  const app = await mount("saved", "delayed-" + outcome);
  const input = document.createElement("input");
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    await click("Set up Duo");
    await click(outcome === "commit" ? "Use this key" : "Cancel setup");
    const row = app.host.querySelector<HTMLElement>('[data-settings-path="security.duo"]');
    assert.ok(row?.closest("[inert]"));
    assert.equal(document.activeElement !== row, true);
    if (outcome === "move") {
      document.body.append(input);
      input.focus();
      input.value = "keep this draft";
    }
    await act(async () => app.reveal.resolve());
    await vi.waitFor(() => assert.equal(app.host.querySelector("[data-startup-loading]") === null, true));
    assert.equal(document.activeElement === (outcome === "move" ? input : row), true);
    if (outcome === "move") assert.equal(input.value, "keep this draft");
  } finally {
    app.reveal.resolve();
    input.remove();
    await app.stop();
  }
});
function linkedDuoLayout() {
  const rect = new DOMRect(0, 0, 10, 10);
  const getClientRects = Object.getOwnPropertyDescriptors(Element.prototype).getClientRects?.value;
  assert.ok(getClientRects);
  let visible = true;
  const layout = vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    return visible && this.matches('[data-settings-path="security.duo"]')
      ? Object.assign([rect], { item: (index: number) => index === 0 ? rect : null })
      : getClientRects.call(this);
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)", addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  const restore = () => {
    layout.mockRestore();
    vi.unstubAllGlobals();
  };
  return { setVisible: (next: boolean) => { visible = next; }, restore };
}
function assertDuoReturn(row: HTMLElement, workspace: Element, keptLaunch: boolean) {
  if (keptLaunch) {
    assert.ok(row.closest(".dashboard-shell") === workspace);
    assert.ok(row.closest("[inert]") === null);
  } else assert.ok(row.closest("[inert]"));
  assert.ok(document.activeElement !== row);
}
it.each([
  ["commit", "", true],
  ["cancel", "", true],
  ["commit", "&start=1&settingsFrom=run", true],
  ["cancel", "&start=1&settingsFrom=run", true],
  ["commit", "", false],
  ["cancel", "&start=1&settingsFrom=run", false],
] as const)("resolves linked Duo focus after delayed %s (workflow suffix %j, focus moved %s)", async (outcome, route, moved) => {
  let app: Awaited<ReturnType<typeof mount>> | undefined;
  const layout = linkedDuoLayout();
  const input = document.createElement("input");
  try {
    const mounted = await mount("saved", "delayed-" + outcome, "/?settings=account&settingsTarget=security.duo" + route);
    app = mounted;
    const duoRow = () => mounted.host.querySelector<HTMLElement>('[data-settings-path="security.duo"]');
    await vi.waitFor(() => {
      assert.equal(button("Set up Duo").disabled, false);
      assert.ok(duoRow());
      assert.equal(document.activeElement === (route ? button("Set up Duo") : duoRow()), true);
    });
    if (route) assert.equal(new URLSearchParams(location.search).get("settingsFrom"), "run");
    const workspace = mounted.host.querySelector(".dashboard-shell");
    assert.ok(workspace);
    const original = duoRow();
    await click("Set up Duo");
    assert.equal(original?.isConnected, false);
    layout.setVisible(false);
    await click(outcome === "commit" ? "Use this key" : "Cancel setup");
    const returned = duoRow();
    assert.ok(returned);
    assertDuoReturn(returned, workspace, route.length > 0);
    if (moved) {
      document.body.append(input);
      input.focus();
      input.value = "keep this draft";
      assert.equal(document.activeElement === input, true);
    }
    await act(async () => {
      layout.setVisible(true);
      returned.setAttribute("data-state", "visible");
      mounted.reveal.resolve();
    });
    await vi.waitFor(() => {
      assert.equal(mounted.host.querySelector("[data-startup-loading]") === null, true);
      assert.ok(button("Edit UCSD username"));
    });
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    assert.equal(document.activeElement === (moved ? input : returned), true);
    if (moved) assert.equal(input.value, "keep this draft");
  } finally {
    app?.reveal.resolve();
    input.remove();
    layout.restore();
    await app?.stop();
  }
});
it.each(["missing", "foreign", "unreadable", "stale"])("keeps Account open after a %s Begin response", async outcome => {
  const app = await mount("saved", outcome);
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    await click("Set up Duo");
    const alert = app.host.querySelector('[data-settings-path="security.duo"] [role="alert"]');
    assert.ok(alert);
    assert.equal(document.activeElement === alert.firstElementChild, true);
    assert.equal(app.host.querySelector(".hub-duo-setup") === null, true);
    assert.deepEqual(app.calls, outcome === "unreadable" || outcome === "stale" ? [] : [["begin", {}]]);
  } finally {
    await app.stop();
  }
});
it.each(["applied", "reject"])("requires both protected saves and readbacks before first Duo setup (%s)", async outcome => {
  const app = await mount("empty", outcome);
  try {
    for (const [index, label] of ["username", "password"].entries()) {
      await vi.waitFor(() => assert.equal(button("Edit UCSD " + label).disabled, false));
      assert.equal(button("Set up Duo").disabled, true);
      await click("Edit UCSD " + label);
      const input = document.querySelector<HTMLInputElement>('[role="dialog"] input');
      assert.ok(input);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic" + index);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Save");
      await vi.waitFor(() => assert.equal(app.story.commands.length, index + 1));
      if (outcome === "reject") {
        assert.equal(button("Set up Duo").disabled, true);
        assert.deepEqual(app.calls, []);
        return;
      }
    }
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    assert.deepEqual(app.calls, []);
  } finally {
    await app.stop();
  }
});

it("ignores a late first Duo operation after leaving Account", async () => {
  const app = await mount("saved", "late");
  try {
    await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
    await click("Set up Duo");
    assert.deepEqual(app.calls, [["begin", {}]]);
    await click("Back to app, Close settings");
    await act(async () => app.late.resolve(Response.json(ready)));
    assert.equal(app.host.querySelector(".hub-duo-setup") === null, true);
    assert.deepEqual(app.calls, [["begin", {}]]);
  } finally {
    await app.stop();
  }
});

it.each(["interrupted", "interrupted-busy", "interrupted-closure", "interrupted-lost", "interrupted-epoch", "interrupted-key", "interrupted-readback"])(
  "offers explicit cancellation only and requires same-workspace empty-key proof (%s)",
  async outcome => {
    const app = await mount("saved", outcome);
    const prefix = "/api/v1/profile/duo/reenrol/";
    const operations = () => app.paths.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length));
    try {
      await vi.waitFor(() => assert.equal(button("Set up Duo").disabled, false));
      assert.deepEqual(operations(), []);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      await click("Set up Duo");
      const heading = app.host.querySelector(".hub-duo-setup h1");
      assert.equal(heading?.textContent, "Interrupted Duo setup");
      assert.equal(app.host.querySelector(".hub-duo-setup .heading p")?.textContent, "Cancel setup to return to Account");
      assert.equal(document.activeElement === heading, true);
      assert.deepEqual([...app.host.querySelectorAll(".hub-duo-setup button")].map(control => control.textContent), ["Cancel setup"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      assert.deepEqual(operations(), ["begin"]);
      await click("Cancel setup");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      assert.deepEqual(operations(), ["begin", "cancel"]);
      assert.deepEqual(app.calls, [["begin", {}], ["cancel", { operationId }]]);
      assert.equal(app.signInFrames(), 0);
      if (outcome !== "interrupted") {
        const alert = app.host.querySelector(".hub-duo-setup [role=alert]");
        assert.match(alert?.textContent ?? "", /^Could not confirm the cancellation$/u);
        assert.equal(button("Reload").disabled, false);
        assert.equal(document.activeElement === alert?.firstElementChild, true);
        assert.equal(button("Cancel setup").disabled, true);
        await click("Cancel setup");
        assert.deepEqual(operations(), ["begin", "cancel"]);
        return;
      }

      const cancelIndex = app.paths.indexOf(prefix + "cancel");
      const stateIndex = app.paths.indexOf("/api/v1/profile/state", cancelIndex + 1);
      assert.ok(stateIndex > cancelIndex);
      assert.ok(app.paths.indexOf("/api/v1/profile/account/duo-keys", stateIndex + 1) > stateIndex);
      assert.equal(document.activeElement?.getAttribute("data-settings-path"), "security.duo");
      assert.equal(button("Set up Duo").disabled, false);
      await click("Set up Duo");
      assert.deepEqual(operations(), ["begin", "cancel", "begin"]);
      assert.equal(app.host.querySelector(".hub-duo-setup h1")?.textContent, "Set up Duo");
    } finally {
      vi.useRealTimers();
      await app.stop();
    }
  },
);
