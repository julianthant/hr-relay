import {
  watchRequests, quiet, type RunEvent, type View,
  PARKED, EVENTS, STREAM, BASELINE, openView,
  unreadCount, DECLARED_GATE_BASELINE, watchRequestsWithQuery, ROW_WAIT_AND_MARGIN_MS, ANSWERED_GATE,
  checkTopic, checkSettingsSave,
  type TopicView, TOPIC_BASELINE, SETTING_SAVES,
} from "./live-update-probes.js";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { SEEDED_DAY, SEEDED_NOW, startSeededServer, type SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { test as scriptedTest } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import { expect, SEEDED_PREFERENCE_WRITE, showLogs, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import { MOCK_DIST_DIR } from "../support/helpers/dashboard/served-fixtures/bundle.js";

test.use({ scenario: "live-lifecycle" });

for (const event of Object.keys(BASELINE) as RunEvent[]) {
  for (const view of Object.keys(BASELINE[event]) as View[]) {
    test(`${event}, ${view}: requests after the event`, async ({ dashboard, page, seeded }) => {
      const seen = watchRequests(page);
      const eventRun = EVENTS[event].run(seeded);
      await openView(dashboard, view, eventRun);
      await quiet(page, seen);
      const row = page.locator(`[data-demo-row-id="${eventRun}"]`).first();
      const before = await row.textContent();
      seen.length = 0;

      EVENTS[event].fire(seeded);

      await expect.poll(() => row.textContent(), { message: "the queue row shows the event" }).not.toBe(before);
      const { shows } = EVENTS[event];
      if (shows !== undefined) await expect(row, "the queue row shows the run's new status").toContainText(shows);
      await quiet(page, seen);
      expect([...seen].sort()).toEqual([...BASELINE[event][view] ?? []].sort());
    });
  }
}

test("notification published: the inbox takes the row from the stream with no request", async ({ dashboard, page, seeded }) => {
  const seen = watchRequests(page);
  await dashboard.open();
  await quiet(page, seen);
  const before = await unreadCount(page);
  seen.length = 0;

  await seeded.drive.publishNotification();

  await expect.poll(() => unreadCount(page), { message: "the inbox shows the published row" }).toBe(before + 1);
  await quiet(page, seen);
  expect(seen).toEqual([]);
});

test("notification row: hovering puts Erase in the time's place and moves nothing", async ({ dashboard, page, seeded }) => {
  await dashboard.open();
  const before = await unreadCount(page);
  await seeded.drive.publishNotification();
  await expect.poll(() => unreadCount(page)).toBe(before + 1);
  await page.getByRole("button", { name: /^Notifications, \d+ unread$/u }).click();
  const inbox = page.getByRole("dialog", { name: "Notifications" });
  const row = inbox.locator(".notice-row").first();
  await expect(row).toBeVisible();
  const boxes = () => row.evaluate(node => [node, ...node.querySelectorAll(".notice-title, .notice-age, .notice-detail")].map(part => {
    const box = part.getBoundingClientRect(); return [box.x, box.y, box.width, box.height];
  }));
  const remove = row.getByRole("button", { name: "Erase" });
  await page.mouse.move(0, 0);
  await expect(remove).toHaveCSS("opacity", "0");
  await expect(row.locator(".notice-age")).toBeVisible();
  await expect(row.locator(".notice-age")).toHaveCSS("opacity", "1");
  await expect.poll(() => inbox.evaluate(node => !node.hasAttribute("data-starting-style") && node.getAnimations().length === 0),
    { message: "the notification panel finishes opening before measuring its rows" }).toBe(true);
  const resting = await boxes();
  await row.hover();
  await expect(remove).toHaveCSS("opacity", "1");
  await expect(row.locator(".notice-age")).toHaveCSS("opacity", "0");
  expect(await boxes()).toEqual(resting);
  const [title, age] = await Promise.all([row.locator(".notice-title").boundingBox(), row.locator(".notice-age").boundingBox()]);
  expect(title !== null && age !== null && title.x + title.width <= age.x).toBe(true);
});

test("notification row: Tab reaches the clear control and Enter clears it through the served command", async ({ dashboard, page, seeded }) => {
  await dashboard.open();
  const unreadBefore = await unreadCount(page);
  await seeded.drive.publishNotification();
  await seeded.drive.publishNotification(true);
  await expect.poll(() => unreadCount(page)).toBe(unreadBefore + 2);
  await page.getByRole("button", { name: /^Notifications, \d+ unread$/u }).click();
  const popover = page.getByRole("dialog", { name: "Notifications" });
  const rows = popover.locator(".notice-row");
  const count = await rows.count();
  const row = rows.first();
  await row.locator("button.notice-main").focus();
  await page.keyboard.press("ArrowRight");
  const people = row.locator(".notice-person");
  await expect(people).toHaveCount(2);
  const person = people.first();
  await person.locator("button.notice-main").focus();
  await page.keyboard.press("Tab");
  const clear = person.getByRole("button", { name: "Erase" });
  await expect(clear).toBeFocused();
  await expect(clear).toHaveCSS("opacity", "1");
  const listedIds = async () => (await (await page.request.get(new URL("/api/v1/notifications", page.url()).href)).json() as { notificationId: string }[]).map(entry => entry.notificationId);
  const before = await listedIds();
  const cleared = await person.getAttribute("data-key");
  expect(before).toContain(cleared);
  expect(before.length, "a sibling notice is listed beside the one cleared").toBeGreaterThan(1);
  const served = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/commands" && response.request().method() === "POST" && response.request().postData()?.includes("notification-clear") === true);
  await page.keyboard.press("Enter");
  expect(await (await served).json()).toMatchObject({ state: "applied" });
  await expect(people).toHaveCount(0);
  await expect(rows).toHaveCount(count);
  const after = await listedIds();
  expect(after).toContain(await row.getAttribute("data-id"));
  expect(after).not.toContain(cleared);
  expect(after.length).toBe(before.length - 1);
  expect(after.every(id => before.includes(id))).toBe(true);
});

for (const view of Object.keys(DECLARED_GATE_BASELINE) as View[]) {
  scriptedTest(`declared gate parking, ${view}: requests after the event`, async ({ dashboard, failures, page, seeded }) => {
    failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
    const seen = watchRequests(page);
    await dashboard.open();
    await dashboard.openWorkflow("Work-Study");
    const runId = await startScriptedRun(seededRequestOver(seeded.baseUrl), SEEDED_NOW, "10812345", { reference: seeded.scripted.reviewReference() });
    const run = await seeded.scripted.drive(runId);
    const row = page.locator(`[data-demo-row-id="${runId}"]`).first();
    await expect(row).toContainText("Running");
    if (view === "that run open") {
      const handoff = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === "/events/v1" && url.searchParams.get("topics")?.split(",").includes(`run:${runId}`) === true;
      }).then(async response => {
        expect(response.status(), response.ok() ? "the run panel stream opens" : await response.text()).toBe(200);
      });
      await Promise.all([dashboard.openRun(runId), handoff]);
    }
    await quiet(page, seen, 2_000);
    seen.length = 0;

    expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "parked-gate" } });

    await expect(row, "the queue row shows the run's new status").toContainText(PARKED);
    if (view === "that run open") await expect(dashboard.runPanel.getByRole("button", { name: "Continue anyway", exact: true }), "the open panel shows the gate").toBeVisible();
    await quiet(page, seen);
    expect([...seen].sort()).toEqual([...DECLARED_GATE_BASELINE[view] ?? []].sort());
  });
}

scriptedTest("an answered gate: the row arrives on the stream and nothing reopens the day, not even after the fallback wait", async ({ dashboard, failures, page, seeded }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "the seeded backend cannot save the chosen workflow");
  const request = seededRequestOver(seeded.baseUrl);
  const seen = watchRequestsWithQuery(page);
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345", { reference: seeded.scripted.reviewReference() });
  const run = await seeded.scripted.drive(runId);
  const row = page.locator(`[data-demo-row-id="${runId}"]`).first();
  await expect(row).toContainText("Running");
  await dashboard.openRun(runId);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "parked-gate" } });
  const approve = dashboard.runPanel.getByRole("button", { name: "Continue anyway", exact: true });
  await expect(approve).toBeVisible();
  await quiet(page, seen, 2_000);
  seen.length = 0;

  await approve.click();

  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status, { message: "the server returned the run to the queue" }).toBe("queued");
  await expect(row, "the queue row left the gate status").not.toContainText(PARKED);
  const settled = await row.textContent();
  await page.waitForTimeout(ROW_WAIT_AND_MARGIN_MS);
  await quiet(page, seen);
  expect(await row.textContent(), "the settled row stays settled").toBe(settled);
  expect(seen.filter(entry => entry === "POST /api/v1/commands"), "one command").toHaveLength(1);
  expect(seen.filter(entry => entry.startsWith("GET /events/v1")).length, "stream opens after the press").toBe(ANSWERED_GATE.stream);
  expect(seen.filter(entry => entry.startsWith("GET /api/v1/dashboard?day=")).length, "day reads after the press").toBe(ANSWERED_GATE.day);
});

for (const event of Object.keys(TOPIC_BASELINE) as RunEvent[]) {
  for (const view of Object.keys(TOPIC_BASELINE[event] ?? {}) as TopicView[]) {
    test(`${event}, ${view}: stream envelopes after the event`, async ({ dashboard, page, seeded }, testInfo) => {
      await checkTopic({ dashboard, page, seeded }, event, view, testInfo);
    });
  }
}

test("opening a run: one stream request and no run reads", async ({ dashboard, page, seeded }) => {
  const seen = watchRequests(page);
  await dashboard.open();
  await quiet(page, seen);
  seen.length = 0;

  await dashboard.openRun(seeded.runIds.runningRun ?? "");
  await showLogs(dashboard.runPanel);
  await quiet(page, seen);

  expect(seen).toEqual([STREAM]);
});

test("a cold link to a run: one stream request, opened with that run", async ({ dashboard, page, seeded }) => {
  const runId = seeded.runIds.runningRun ?? "";
  const seen = watchRequests(page);
  const streams: string[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (url.pathname === "/events/v1") streams.push(url.searchParams.get("topics") ?? ""); });
  const url = new URL("/", seeded.baseUrl);
  url.searchParams.set("day", SEEDED_DAY);
  url.searchParams.set("run", runId);
  url.searchParams.set("section", "logs");

  await page.goto(url.toString());
  await dashboard.expectRunOpen(runId);
  await showLogs(dashboard.runPanel);
  await quiet(page, seen);

  expect(streams, "the first connection carries the run topic and nothing reopens it").toEqual([`dashboard-day:${SEEDED_DAY},run:${runId}`]);
  expect(seen.filter(request => /\/runs\//u.test(request)), "the panel comes from the stream, not a run read").toEqual([]);
});

test("a note-only commit reaches the open panel with no request", async ({ dashboard, page, seeded }) => {
  const runId = seeded.runIds.runningRun ?? "";
  const seen = watchRequests(page);
  await dashboard.open();
  await dashboard.openRun(runId);
  await showLogs(dashboard.runPanel);
  await quiet(page, seen);
  seen.length = 0;

  seeded.drive.addRunningNote("A note that moves no queue row");

  await expect(dashboard.runPanel.getByText("A note that moves no queue row")).toBeVisible();
  await quiet(page, seen);
  expect(seen).toEqual([]);
});

test("the open-gate run's refusal shows from the stream, with no run read and no reconnect", async ({ dashboard, page, seeded }) => {
  const seen = watchRequests(page);
  await dashboard.open();
  await quiet(page, seen);
  seen.length = 0;

  await dashboard.openRun(dashboard.runId("openGateRun"));
  await expect(dashboard.runPanel.getByText("These logs don't match this run.", { exact: true })).toBeVisible();
  await quiet(page, seen);
  expect(seen, "opening a run costs its one stream request").toEqual([STREAM]);
  const runningRow = page.locator(`[data-demo-row-id="${seeded.runIds["runningRun"]}"]`).first();
  const before = await runningRow.textContent();
  seen.length = 0;

  seeded.drive.finishRunningStep();
  await expect.poll(() => runningRow.textContent(), { message: "the queue row shows the event" }).not.toBe(before);
  await expect(dashboard.runPanel.getByText("These logs don't match this run.", { exact: true }), "the refusal is still shown").toBeVisible();
  await quiet(page, seen);
  expect(seen, "the queue keeps updating and the refused panel reads nothing").toEqual([]);
});

const settingsTest = test.extend<{ seeded: SeededServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright parses fixture dependencies from this pattern.
  seeded: async ({}, use) => {
    const server = await startSeededServer({ distDir: MOCK_DIST_DIR, bundle: { proof: "working-tree" }, productApp: true, liveSettings: true });
    try {
      await use(server);
    } finally {
      await server.close();
    }
  },
});

for (const [label, expected] of Object.entries(SETTING_SAVES)) {
  settingsTest(`a ${label} save: ${String(expected.length)} request(s), one settings row, none for a refusal`, async ({ dashboard, page, seeded }) => {
    await checkSettingsSave({ dashboard, page, seeded }, label, expected);
  });
}
