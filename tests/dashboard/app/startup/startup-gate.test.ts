// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { active, dashboardServer, never, start } from "./startup-harness.js";

const loadingLabel = (host: HTMLElement) => host.querySelector("[data-startup-loading]")?.getAttribute("aria-label");

it("shows the loading screen, not the sign-in page, while the session is unknown", async () => {
  const app = await start({ "/api/v1/profile/state": never });
  try {
    assert.equal(loadingLabel(app.host), "Starting Relay");
    assert.equal(app.host.querySelector("form") === null, true);
    assert.equal(app.signInFrames(), 0);
  } finally { await app.stop(); }
});

it("hands a signed-in start to the dashboard without ever mounting the sign-in page", async () => {
  let resumes = 0;
  const server = dashboardServer();
  const app = await start({
    "/api/v1/profile/state": () => Response.json(active),
    "/api/v1/profile/resume": () => {
      resumes++;
      throw new Error("unexpected resume");
    },
  }, server);
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector(".dashboard-shell")));
    assert.equal(resumes, 0);
    assert.equal(loadingLabel(app.host), undefined);
    assert.equal(app.signInFrames(), 0);
    assert.equal(app.host.querySelector(".hub-onboarding") === null, true);
    assert.equal(app.frames[0], "loading");
    assert.equal(app.frames.at(-1), "dashboard");
    assert.ok(!app.frames.includes("sign-in") && !app.frames.includes("skeleton"), `frames: ${app.frames.join(" > ")}`);
    console.log(`[frames] ${app.frames.join(" > ")}`);
  } finally { await app.stop(); }
});

it("shows recovery for a workspace the server did not open", async () => {
  const app = await start({ "/api/v1/profile/state": () => Response.json({ state: "signed-out", signUpRequired: false }) });
  try {
    assert.ok(app.host.querySelector("[data-start-failure-cause]"));
    assert.equal(app.host.querySelector("form"), null);
    assert.equal(loadingLabel(app.host), undefined);
  } finally { await app.stop(); }
});

it("shows the catalog reason and reload action for a refused start", async () => {
  const app = await start({ "/api/v1/profile/state": () => Response.json({ state: "refused", code: "PROFILE_MULTIPLE_PEOPLE", message: "2 people are set up in this installation. Relay opens for only one." }) });
  try {
    assert.match(app.host.textContent ?? "", /Couldn.t start Relay.*Reload/u);
    assert.equal(app.host.querySelector("[data-start-failure-cause]")?.textContent, "2 people are set up in this installation. Relay opens for only one.");
    assert.equal(app.host.querySelector("form"), null);
  } finally { await app.stop(); }
});

it("shows the existing failure state, not an endless loader, when the session read fails", async () => {
  const app = await start({ "/api/v1/profile/state": () => { throw new TypeError("synthetic read failure"); } });
  try {
    assert.equal(loadingLabel(app.host), undefined);
    assert.match(app.host.querySelector('[role="alert"]')?.textContent ?? "", /./);
  } finally { await app.stop(); }
});

it("shows the dashboard with the queue's failure notice when the day read fails", async () => {
  const server = dashboardServer();
  const app = await start({}, (url, init) => new URL(url).pathname === "/api/v1/profile/state" ? Response.json(active)
    : url.includes("/events/v1?") ? new Response("unavailable", { status: 503 }) : server(url, init));
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 20_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.host.querySelector('.dashboard-shell [role="alert"]')?.textContent ?? "", /./);
  } finally { await app.stop(); }
}, 30_000);
