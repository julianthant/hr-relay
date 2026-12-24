// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { duoSetupPage } from "../../../src/dashboard/app/workspace-signals-model.js";
import { SETTINGS_READ_DEADLINE_MS } from "../../../src/dashboard/client/read-deadline.js";
import { firstDuoIdle, firstDuoKeyReadback, firstDuoReady } from "../../support/fixtures/dashboard/first-duo-ceremony.js";
import { settingsStoryServer } from "../../support/fixtures/dashboard/settings-story-fixtures.js";
import { active, dashboardServer, start, type Answer } from "./startup/startup-harness.js";

const operationId = "00000000-0000-4000-8000-000000000003";
const initial = { ...active, duoState: "not-set-up", account: {} };
const ready = firstDuoReady(initial.profileId, operationId);
const prefix = "/api/v1/profile/duo/reenrol/";
const profilePath = "/api/v1/profile/state";
const keyPath = "/api/v1/profile/account/duo-keys";

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const control = [...host.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
  assert.ok(control, label);
  return control;
}

const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });

type ReadAnswer = (init?: RequestInit) => ReturnType<Answer>;

async function mount(answers: Record<string, ReadAnswer>, ceremony: Record<string, Answer>) {
  const story = settingsStoryServer({ credentials: "saved", save: "applied" });
  const fallback = dashboardServer();
  const reads: Record<string, ReadAnswer> = {
    [profilePath]: () => Response.json(initial),
    "/api/v1/settings/editable": () => story.fetchImpl("http://fixture.test/api/v1/settings/editable"),
    ...answers,
  };
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    const read = reads[path];
    if (read !== undefined) return read(init);
    if (!path.startsWith(prefix)) return fallback(url, init);
    const action = path.slice(prefix.length);
    const reply = ceremony[action];
    assert.ok(reply, action);
    assert.ok(typeof init?.body === "string");
    const body = action === "begin" ? {} : action === "reopen" ? { operationId, generation: 0 } : { operationId };
    assert.deepEqual(JSON.parse(init.body), body);
    return reply();
  }, "/?settings=account");
  await act(async () => duoSetupPage.preload());
  return {
    ...app,
    click: (label: string) => act(async () => button(app.host, label).click()),
    actions: () => app.paths.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length)),
  };
}

function assertHeld(host: HTMLElement) {
  const alert = host.querySelector(".hub-duo-setup footer [role=alert]");
  assert.equal(alert?.textContent, "Duo setup could not be verified. Reload to check Account.");
  assert.equal(document.activeElement === alert?.firstElementChild, true);
  assert.equal(button(host, "Use this key").disabled, true);
  assert.equal(button(host, "Cancel setup").disabled, true);
}

it("keeps the open browser and keyboard focus after an overlapping Reopen poll settles late", async () => {
  const idle = firstDuoIdle(ready);
  const reopen = Promise.withResolvers<Response>();
  const poll = Promise.withResolvers<Response>();
  const app = await mount({}, {
    begin: () => Response.json({ ...idle, browser: { state: "closed", generation: 0 } }),
    reopen: () => reopen.promise,
    read: () => poll.promise,
  });
  try {
    await vi.waitFor(() => assert.equal(button(app.host, "Set up Duo").disabled, false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await app.click("Set up Duo");
    button(app.host, "Reopen").focus();
    await app.click("Reopen");
    await tick();
    assert.deepEqual(app.actions(), ["begin", "reopen", "read"]);
    await act(async () => reopen.resolve(Response.json(idle)));
    assert.equal(button(app.host, "Open Duo").disabled, false);
    assert.equal(document.activeElement === button(app.host, "Open Duo"), true);
    await act(async () => poll.resolve(Response.json({ ...idle, browser: { state: "reopening", generation: 1 } })));
    assert.equal(button(app.host, "Open Duo").disabled, false);
    assert.equal(document.activeElement === button(app.host, "Open Duo"), true);
    assert.doesNotMatch(app.host.textContent ?? "", /preparing the setup browser/u);
  } finally {
    await app.stop();
    await act(async () => {
      reopen.resolve(Response.json(idle));
      poll.resolve(Response.json(idle));
    });
    vi.useRealTimers();
  }
});

it.each(["empty", "refused", "foreign epoch"] as const)("holds first Duo commit and focuses reload instructions after %s key readback", async outcome => {
  let committed = false;
  const keyRead = Promise.withResolvers<Response>();
  const app = await mount({
    "/api/v1/profile/state": () => Response.json(committed ? active : initial),
    [keyPath]: () => keyRead.promise,
  }, {
    begin: () => Response.json(ready),
    commit: () => {
      committed = true;
      return Response.json(active);
    },
  });
  try {
    await vi.waitFor(() => assert.equal(button(app.host, "Set up Duo").disabled, false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await app.click("Set up Duo");
    button(app.host, "Use this key").focus();
    await app.click("Use this key");
    assert.ok(app.host.querySelector(".hub-duo-setup"));
    assert.equal(button(app.host, "Saving…").disabled, true);
    assert.deepEqual(app.paths.filter(path => path === "/api/v1/profile/state" || path === prefix + "commit" || path === keyPath),
      ["/api/v1/profile/state", prefix + "commit", "/api/v1/profile/state", keyPath]);
    await act(async () => keyRead.resolve(firstDuoKeyReadback(active.profileId, active.epoch, outcome)));
    assertHeld(app.host);
    await app.click("Use this key");
    await app.click("Cancel setup");
    await tick();
    await tick();
    assert.deepEqual(app.actions(), ["begin", "commit"]);
    assert.equal(app.paths.filter(path => path === keyPath).length, 1);
  } finally {
    await app.stop();
    await act(async () => keyRead.resolve(firstDuoKeyReadback(active.profileId, active.epoch, outcome)));
    vi.useRealTimers();
  }
});

it.each(["profile", "inventory"] as const)("holds first Duo commit and cancels a stalled %s readback at its deadline", async stalled => {
  let committed = false;
  const late = Promise.withResolvers<Response>();
  const signals: (AbortSignal | null | undefined)[] = [];
  const hold: ReadAnswer = init => {
    signals.push(init?.signal);
    return late.promise;
  };
  const keys = () => Response.json({ profileId: active.profileId, epoch: active.epoch, snapshot: { revision: 2,
    keys: [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Test key", addedAt: "2026-11-10T16:30:00.000Z" }] } });
  const lateReply = () => stalled === "profile" ? Response.json(active) : keys();
  const app = await mount({
    [profilePath]: init => committed && stalled === "profile" ? hold(init) : Response.json(committed ? active : initial),
    [keyPath]: stalled === "inventory" ? hold : keys,
  }, {
    begin: () => Response.json(ready),
    commit: () => {
      committed = true;
      return Response.json(active);
    },
  });
  const readbackPaths = () => app.paths.filter(path => path === profilePath || path === prefix + "commit" || path === keyPath);
  const expected = [profilePath, prefix + "commit", profilePath, ...(stalled === "inventory" ? [keyPath] : [])];
  try {
    await vi.waitFor(() => assert.equal(button(app.host, "Set up Duo").disabled, false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await app.click("Set up Duo");
    button(app.host, "Use this key").focus();
    await app.click("Use this key");
    assert.deepEqual(readbackPaths(), expected);
    assert.equal(signals.length, 1);
    await act(async () => vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS - 1));
    assert.equal(button(app.host, "Saving…").disabled, true);
    assert.equal(button(app.host, "Cancel setup").disabled, true);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    assertHeld(app.host);
    assert.equal(signals[0]?.aborted, true);
    await act(async () => late.resolve(lateReply()));
    await app.click("Use this key");
    await app.click("Cancel setup");
    await tick();
    await tick();
    assertHeld(app.host);
    assert.deepEqual(app.actions(), ["begin", "commit"]);
    assert.deepEqual(readbackPaths(), expected);
    assert.equal(signals.length, 1);
    assert.equal(app.paths.includes("/api/v1/commands"), false);
  } finally {
    await app.stop();
    await act(async () => late.resolve(lateReply()));
    vi.useRealTimers();
  }
});
