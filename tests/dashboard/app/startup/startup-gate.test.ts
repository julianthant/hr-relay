// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { STARTUP_READ_DEADLINE_MS } from "../../../../src/dashboard/state/use-bootstrap.js";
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

it.each(["deadline", "unmount"])("cancels a pending startup read on %s", async outcome => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  const app = await start({}, async (url, init) => {
    assert.equal(new URL(url).pathname, "/api/v1/profile/state");
    signal = init?.signal;
    return reply.promise;
  });
  let stopped = false;
  try {
    assert.equal(loadingLabel(app.host), "Starting Relay");
    assert.equal(signal?.aborted, false);
    if (outcome === "unmount") {
      await app.stop();
      stopped = true;
    } else {
      await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS - 1));
      assert.equal(loadingLabel(app.host), "Starting Relay");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      assert.equal(loadingLabel(app.host), undefined);
      assert.match(app.host.querySelector('[role="alert"]')?.textContent ?? "", /could not read the workspace status/u);
      assert.equal(app.host.querySelector("button")?.textContent, "Reload");
    }
    assert.equal(signal?.aborted, true);
    await act(async () => {
      reply.resolve(Response.json(active));
      await vi.advanceTimersByTimeAsync(2_000);
    });
    assert.deepEqual(app.paths, ["/api/v1/profile/state"]);
    assert.equal(app.host.querySelector(".dashboard-shell") === null, true);
    if (!stopped) assert.match(app.host.querySelector('[role="alert"]')?.textContent ?? "", /could not read the workspace status/u);
  } finally {
    if (!stopped) await app.stop();
    vi.useRealTimers();
  }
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
  ["PROFILE_TRANSITION_BLOCKED", "untrusted service details", "Relay cannot open the workspace yet. Wait a moment, then reload."],
  ["PROFILE_SESSION_STALE", "untrusted service details", "Workspace access changed. Reload Relay to reconnect."],
  ["PROFILE_AUTHORITY_CHANGED", "untrusted service details", "Workspace access changed. Reload Relay to reconnect."],
  ["PROFILE_RUNTIME_START_FAILED", "untrusted service details", "The workspace could not start. Quit Relay completely, then reopen it."],
  ["PROFILE_ACCOUNT_DELETION_REFUSED", "untrusted service details", "Relay could not finish or confirm the account deletion. Quit Relay completely, then reopen it."],
])("shows workspace recovery for %s with %s", async (code, message, expected) => {
  const app = await start({ "/api/v1/profile/state": () => Response.json({ state: "refused", code, message }) });
  try {
    const alerts = app.host.querySelectorAll('[role="alert"]');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]?.textContent ?? "", /Could not start Relay/u);
    const cause = alerts[0]?.querySelector("[data-start-failure-cause]");
    const restart = code === "PROFILE_RUNTIME_START_FAILED" || code === "PROFILE_ACCOUNT_DELETION_REFUSED";
    assert.equal(cause?.textContent, `Could not start Relay: ${restart ? "Quit and reopen Relay · " : ""}${expected}`);
    const reload = app.host.querySelector("button");
    if (restart) assert.equal(reload === null, true);
    else {
      assert.equal(reload?.textContent, "Reload");
      assert.equal(reload?.getAttribute("aria-describedby"), cause?.id);
    }
    assert.doesNotMatch(app.host.textContent ?? "", /untrusted service details/u);
    assert.equal(app.host.querySelector("form") === null, true);
  } finally { await app.stop(); }
});

it.each([
  { state: "refused", code: "STORAGE_AUTOMATIC_REPAIR_REFUSED" },
  { state: "error", code: "PROFILE_RUNTIME_START_FAILED" },
])("names the run whose damaged record stops the start for $code", async reply => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const app = await start({ "/api/v1/profile/state": () => Response.json({ ...reply, unreadableWriteRunId: runId }) });
  try {
    assert.equal(app.host.querySelector('[role="alert"] [data-start-summary]')?.textContent,
      reply.state === "error" ? "Could not start Relay: Quit and reopen Relay" : "Could not start Relay: Ask support to check the workspace");
    assert.equal(app.host.querySelector('[role="alert"] [data-start-failure-cause]')?.textContent,
      `Could not start Relay: ${reply.state === "error" ? "Quit and reopen Relay" : "Ask support to check the workspace"} · `
      + `Could not open the workspace. The save record for run ${runId} is damaged. The data is kept. Reopening Relay does not help. Ask support to repair the record.`);
  } finally { await app.stop(); }
});

it("shows the existing failure state, not an endless loader, when the session read fails", async () => {
  const app = await start({ "/api/v1/profile/state": () => { throw new TypeError("synthetic read failure"); } });
  try {
    assert.equal(loadingLabel(app.host), undefined);
    const cause = app.host.querySelector('[role="alert"] [data-start-failure-cause]');
    assert.equal(cause?.textContent, "Could not start Relay: Relay could not read the workspace status. Reload to check again.");
    const reload = app.host.querySelector("button");
    assert.equal(reload?.textContent, "Reload");
    assert.equal(reload?.getAttribute("aria-describedby"), cause?.id);
    assert.equal(app.host.querySelector(".dashboard-shell") === null, true);
    assert.equal(app.signInFrames(), 0);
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
      "Could not start Relay: Relay found multiple local workspace records. Ask support to check which one to open."), { timeout: 3000 });
    assert.equal(app.host.querySelector("form") === null, true);
    assert.doesNotMatch(app.host.textContent ?? "", /private diagnostic/u);
    assert.equal(app.host.querySelector(".dashboard-shell") === null, true);
  } finally { await app.stop(); }
});
