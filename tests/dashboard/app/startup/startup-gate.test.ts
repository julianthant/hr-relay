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
    assert.match(app.host.querySelector("[data-start-failure-cause]")?.textContent ?? "", /workspace is unavailable.*reload/u);
    assert.equal(app.host.querySelector("form") === null, true);
    assert.equal(loadingLabel(app.host), undefined);
  } finally { await app.stop(); }
});

it.each([
  ["PROFILE_MULTIPLE_PEOPLE", "2 people are set up in this installation. Relay opens for only one.", "Relay found 2 local workspace records. Ask support to check which one to open."],
  ["PROFILE_MULTIPLE_PEOPLE", "3 untrusted service details", "Relay found multiple local workspace records. Ask support to check which one to open."],
  ["PROFILE_AUTHORITY_UNAVAILABLE", "untrusted service details", "The workspace is unavailable. Try reloading Relay. If it still won’t open, contact support."],
  ["PROFILE_TRANSITION_BLOCKED", "untrusted service details", "Relay can’t open the workspace yet. Wait a moment, then reload."],
  ["PROFILE_SESSION_STALE", "untrusted service details", "Workspace access changed. Reload Relay to reconnect."],
  ["PROFILE_AUTHORITY_CHANGED", "untrusted service details", "Workspace access changed. Reload Relay to reconnect."],
  ["PROFILE_RUNTIME_START_FAILED", "untrusted service details", "The workspace couldn’t start. Restart Relay."],
])("shows workspace recovery for %s with %s", async (code, message, expected) => {
  const app = await start({ "/api/v1/profile/state": () => Response.json({ state: "refused", code, message }) });
  try {
    assert.match(app.host.textContent ?? "", /Couldn.t start Relay.*Reload/u);
    assert.equal(app.host.querySelector("[data-start-failure-cause]")?.textContent, expected);
    assert.doesNotMatch(app.host.textContent ?? "", /untrusted service details/u);
    assert.equal(app.host.querySelector("form") === null, true);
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

it("shows the safe served reason when a recovery read settles a late refusal", async () => {
  let reads = 0;
  const app = await start({ "/api/v1/profile/state": () => {
    if (++reads === 1) return Response.json({ state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
    return Response.json({ state: "refused", code: "PROFILE_MULTIPLE_PEOPLE", message: "private diagnostic" });
  } });
  try {
    await vi.waitFor(() => assert.equal(app.host.querySelector("[data-start-failure-cause]")?.textContent,
      "Relay found multiple local workspace records. Ask support to check which one to open."), { timeout: 3000 });
    assert.equal(app.host.querySelector("form") === null, true);
    assert.doesNotMatch(app.host.textContent ?? "", /private diagnostic/u);
    assert.equal(app.host.querySelector(".dashboard-shell") === null, true);
  } finally { await app.stop(); }
});
