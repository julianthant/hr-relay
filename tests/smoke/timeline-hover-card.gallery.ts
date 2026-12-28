import type { Locator, Page } from "@playwright/test";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/timeline/hover-card";

async function mount(page: Page, story: string | { labels: string[]; active: number }) {
  await page.evaluate(id => {
    const render: unknown = Reflect.get(window, "mount");
    if (typeof render !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(render, window, [typeof id === "string" ? { story: id } : id]);
  }, story);
}

test.use({ viewport: { width: 1280, height: 720 } });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

async function checkStrip(page: Page, width: number, labels: string[]) {
  await page.setViewportSize({ width, height: width === 1440 ? 900 : 720 });
  await page.getByRole("main").evaluate((main, collapsed) => {
    main.style.marginLeft = collapsed ? "0px" : "var(--ds-sidebar-width)";
  }, width === 1024);
  const timeline = page.getByRole("navigation", { name: "Run timeline" });
  const column = await page.locator(".dashboard-log-column").boundingBox();
  expect(column!.width).toBe(width === 1440 ? 812 : 652);
  const names = timeline.locator(".log-word > span:visible");
  await expect(names).toHaveText(labels);
  const bars = await timeline.locator(".log-word + span").evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, right } = node.getBoundingClientRect();
    return { x, y, width, right };
  }));
  expect(bars).toHaveLength(labels.length);
  for (const [index, bar] of bars.entries()) {
    const name = names.nth(index);
    await expect(name).toHaveCSS("white-space", "nowrap");
    const label = await name.boundingBox();
    expect(Math.abs(bar.width - bars[0].width)).toBeLessThan(1);
    expect(bar.y).toBe(bars[0].y);
    expect(label!.y + label!.height).toBeLessThan(bar.y);
    expect(label!.x).toBeGreaterThanOrEqual(bar.x);
    expect(label!.x + label!.width).toBeLessThanOrEqual(bar.right);
  }
}

async function checkCardFit(page: Page, name: string, metadata?: string) {
  const card = page.locator(".ds-tooltip--card > .log-step-card");
  const title = card.locator(".log-step-card-title");
  const meta = card.locator(".log-step-card-meta");
  await expect(title).toBeVisible();
  await expect(title).toHaveText(name);
  await expect(title).toHaveCSS("text-overflow", "clip");
  await expect(meta).toBeVisible();
  await expect(meta).toHaveCSS("white-space", "nowrap");
  for (const part of [card, title, meta]) {
    expect(await part.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
  }
  const heading = await title.boundingBox();
  const status = await meta.boundingBox();
  expect(heading!.x + heading!.width).toBeLessThanOrEqual(status!.x);
  if (metadata !== undefined) {
    await expect(meta).toHaveText(metadata);
    expect(heading!.height).toBeGreaterThan(status!.height);
  }
}

async function checkCard(page: Page, name: string, metadata?: string) {
  const step = page.getByRole("navigation", { name: "Run timeline" }).getByRole("group", { name: name + " · " });
  await step.focus();
  await checkCardFit(page, name, metadata);
  await expect(step).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".ds-tooltip--card > .log-step-card .log-step-card-title")).toBeHidden();
  await step.locator(".log-word > span").hover();
  await checkCardFit(page, name, metadata);
}

test("crowded timeline names stay above their bars and reveal the full step on focus and hover", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const lookup = ["Search for person", "Cross-check identity", "Read employment status", "Read CRM dates"];
  await mount(page, { labels: lookup, active: 1 });
  const timeline = page.getByRole("navigation", { name: "Run timeline" });
  for (const width of [1280, 1024]) {
    await checkStrip(page, width, lookup);
  }
  const onboarding = [
    "Read and validate hire data", "Check UCPath duplicates", "Search I-9 profiles", "Review UCPath hire findings",
    "Create or reuse the I-9 record", "File and verify the UCPath hire", "Fill verified master results",
  ];
  await mount(page, { labels: onboarding, active: 0 });
  await checkStrip(page, 1440, onboarding);
  const active = timeline.locator('[aria-current="step"]');
  await expect(active).toHaveCount(1);
  await expect(active.locator(".log-meta > span")).toHaveText("In progress");
  await expect(active.locator(".log-meta > span")).toBeVisible();
  const title = active.locator(".log-word > span");
  await expect(title).toHaveText("Read and validate hire data");
  expect((await title.boundingBox())!.width).toBeLessThan(112);
  await expect(title).toHaveCSS("overflow", "hidden");
  await expect(title).toHaveCSS("text-overflow", "ellipsis");
  expect(await title.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await checkCard(page, "Read and validate hire data");
  const i9 = ["Read and approve PDFs", "Look up in roster", "Check retention and collect results", "Save results and append to the tracker"];
  await mount(page, { labels: i9, active: 3 });
  await checkCard(page, "Check retention and collect results", "Done · 14s");
  await mount(page, "run-panel/timeline/long-duo");
  for (const width of [1280, 1024]) {
    await checkStrip(page, width, ["Extract", "Check", "Timecard", "Approve", "Terminations", "UCPath", "Finalize"]);
  }
  const short = timeline.getByRole("group", { name: /^Pending terminations · /u }).locator(".log-word > span");
  await expect(short).toHaveCSS("white-space", "nowrap");
  await expect(short).toHaveCSS("text-overflow", "ellipsis");
  const current = timeline.locator('[aria-current="step"] .log-word > span');
  expect(await current.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await checkCard(page, "Pending terminations");
  await mount(page, STORY);
  const running = timeline.getByRole("button", { name: /^Read timecard · /u });
  await expect(running.locator(".log-word > span")).toBeVisible();
  await expect(timeline.locator('[aria-current="step"] .log-meta > span')).toHaveText("In progress");
  await expect(running.locator(".log-meta > span")).toBeVisible();
});

test("the current step keeps focus when Duo begins and clears", async ({ page }) => {
  await mount(page, "run-panel/logs/claimed");
  const running = page.getByRole("group", { name: "Read request · In progress", exact: true });
  await running.focus();
  await mount(page, "run-panel/logs/needs-duo");
  await expect(page.getByRole("group", { name: "Read request · Duo · 11m 39s", exact: true })).toBeFocused();
  await mount(page, "run-panel/logs/claimed");
  await expect(running).toBeFocused();
  await expect(page.locator("[data-duo-wait]")).toHaveCount(0);
  await expect(page.getByText(/Approve the Duo push|Needs Duo/u)).toHaveCount(0);
});

test("only live substeps spin and both motion preferences stop them", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mount(page, STORY);
  const stage = page.getByRole("button", { name: /^Read timecard · / });
  await stage.focus();
  const ring = page.locator(".log-step-card svg.lucide-loader-circle");
  await expect(ring).toBeVisible();
  await expect(ring).toHaveCSS("animation-name", "none");
  await page.locator("html").evaluate(html => { html.dataset.motion = "on"; });
  await expect(ring).toHaveCSS("animation-name", "spin");
  await expect(ring).toHaveCSS("animation-iteration-count", "infinite");
  await expect(page.locator(".log-step-card svg").last()).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(ring).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mount(page, "run-panel/pause/paused");
  await stage.focus();
  await expect(ring).toHaveCSS("animation-name", "none");
});

test("the running step's card lists its substeps and a step without substeps shows its name and state", async ({ page }) => {
  await mount(page, STORY);
  const timeline = page.getByRole("navigation", { name: "Run timeline" });
  await timeline.getByRole("button", { name: /^Read timecard · / }).focus();
  const card = page.locator(".log-step-card");
  await expect(card).toBeVisible();
  await expect(card.getByRole("list", { name: "Read timecard substeps" }).getByRole("listitem")).toHaveCount(2);
  await saveStateFrame(page, `${STORY}/running`, 1280);
  await timeline.getByRole("group", { name: /^Finalize document · / }).focus();
  await expect(card).toContainText("Finalize document");
  await expect(card.getByRole("listitem")).toHaveCount(0);
  const [cardBox, panelBox] = [await card.boundingBox(), await timeline.boundingBox()];
  expect(cardBox!.x + cardBox!.width, "the last step's card ends inside the panel").toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
  expect(cardBox!.x).toBeGreaterThanOrEqual(panelBox!.x);
  await saveStateFrame(page, `${STORY}/no-substeps`, 1280);
});

async function checkDuoHeader(page: Page, panel: Locator) {
  const runTitle = page.getByRole("heading", { level: 2, name: "Alex Morgan", exact: true });
  const header = panel.locator("header", { has: runTitle });
  await expect(header).toHaveCount(1);
  await expect(header.locator(runTitle)).toBeVisible();
  await expect(header).not.toContainText("Needs Duo");
  const accessibleHeader = await header.ariaSnapshot();
  expect(accessibleHeader).toContain("Alex Morgan");
  expect(accessibleHeader).not.toContain("Needs Duo");
  await expect(header.locator(".log-status")).toBeEmpty();
  await expect(header.locator(".log-status")).toHaveCSS("display", "none");
  await expect(header.getByRole("button", { name: "Search logs", exact: true })).toBeVisible();
  await expect(header.getByRole("button", { name: "More actions", exact: true })).toBeVisible();
}

async function checkDuoLogRows(step: Locator, approval: Locator, logs: Locator, wait: string) {
  const approvalRow = step.locator("[data-log-block] > div > div", { has: approval });
  for (const row of [step, approvalRow]) {
    const timestamp = row.locator(":scope > time");
    await expect(timestamp).toBeVisible();
    await expect(timestamp).toHaveText("09:31:00");
    const lines = await timestamp.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set(Array.from(range.getClientRects(), line => line.top)).size;
    });
    expect(lines).toBe(1);
  }
  await expect(logs.locator("time")).toHaveCount(2);
  await expect(logs).not.toContainText("Duo ·");
  await expect(logs).not.toContainText(wait);
}

for (const { width, story, name, wait } of [
  { width: 1024, story: "logs/needs-duo", name: "Read request", wait: "11m 39s" },
  { width: 1440, story: "logs/needs-duo", name: "Read request", wait: "11m 39s" },
  { width: 1024, story: "timeline/long-duo", name: "Finalize · Kuali finalization", wait: "123h 11m" },
]) {
  test(`${story} shows one Duo timer below the waiting bar at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    if (story === "timeline/long-duo") await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, `run-panel/${story}`);
    const panel = page.getByRole("region", { name: "Selected run logs", exact: true });
    await expect(panel).toHaveCount(1);
    const timeline = panel.getByRole("navigation", { name: "Run timeline", exact: true });
    await expect(timeline.locator("[data-duo-wait]")).toHaveCount(1);
    await expect(timeline.locator("time")).toHaveText(wait);
    const stage = timeline.getByRole("group", { name: `${name} · Duo · ${wait}`, exact: true });
    const title = stage.locator(".log-word > span");
    const elapsed = stage.locator(".log-meta > span");
    await expect(title).toBeVisible();
    await expect(title).toHaveText(story === "timeline/long-duo" ? "Finalize" : "Read request");
    await expect(title).toBeInViewport({ ratio: 1 });
    await expect(elapsed).toBeVisible();
    await expect(elapsed).toHaveText(`Duo · ${wait}`);
    expect((await timeline.locator(".log-strip").innerText()).match(/Duo ·/gu)).toHaveLength(1);
    await checkDuoHeader(page, panel);
    await expect(elapsed).toBeInViewport({ ratio: 1 });
    await expect(elapsed).toHaveCSS("white-space", "nowrap");
    expect(await elapsed.evaluate(node => getComputedStyle(node, "::before").content)).toBe("none");
    const bar = stage.locator(".log-word + span");
    await expect(bar).toHaveCSS("background-image", /repeating-linear-gradient/u);
    const logs = panel.getByRole("region", { name: "Run logs", exact: true });
    await expect(logs).toHaveCount(1);
    const step = logs.getByRole("region", { name: story === "timeline/long-duo" ? "Kuali finalization" : "Read request", exact: true });
    const approval = page.getByText("Approve the Duo push on your phone to sign in to CRM.", { exact: true });
    await expect(approval).toHaveCount(1);
    await expect(step.locator(approval)).toBeVisible();
    const bounds = await bar.boundingBox();
    const heading = await title.boundingBox();
    expect(heading!.y + heading!.height).toBeLessThanOrEqual(bounds!.y);
    expect((await elapsed.boundingBox())!.y).toBeGreaterThanOrEqual(bounds!.y + bounds!.height);
    await checkDuoLogRows(step, approval, logs, wait);
    const timer = await elapsed.boundingBox();
    expect(timer!.x).toBeLessThan(bounds!.x + bounds!.width);
    expect(timer!.x + timer!.width).toBeGreaterThan(bounds!.x);
    expect(timer!.y + timer!.height).toBeLessThanOrEqual((await logs.boundingBox())!.y);
    for (const other of await page.locator(".log-cell:not([data-duo-wait]) .log-meta > span:visible").all()) {
      const box = await other.boundingBox();
      expect(box!.x + box!.width <= timer!.x || box!.x >= timer!.x + timer!.width).toBe(true);
    }
  });
}
