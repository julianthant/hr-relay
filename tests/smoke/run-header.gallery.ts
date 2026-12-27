import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { watchListTop } from "../support/helpers/dashboard/smoke/review-layout.js";

for (const viewport of [{ width: 1024, height: 700 }, { width: 512, height: 420 }]) {
  test(`review keeps the list still after a failed refresh at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount("run-panel/review-notice/refresh-failed");
    const review = page.getByRole("dialog", { name: "Review records" });
    const check = review.getByRole("button", { name: "Check result" });
    await expect(review.getByText("Save unclear · Could not refresh review", { exact: true })).toBeVisible();
    await check.hover();
    const checkTop = await watchListTop(review);
    await check.click();
    await expect(check).toHaveCount(0);
    await expect(review.getByLabel("Record review cards")).toBeFocused();
    await checkTop();
  });
}

const instruction = "Make Reviewed contact address match the address under Emergency Information or Employee";

async function checkConflict(review: Locator, record: number, scrolls: boolean) {
  const action = review.getByRole("button", { name: "Discard changes", exact: true });
  const message = review.getByRole("alert").getByText(`Record ${record}: ${instruction}`, { exact: true });
  await expect(message).toBeInViewport({ ratio: 1 });
  expect(await message.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(40);
  await action.hover();
  const before = await action.boundingBox();
  if (scrolls) {
    await action.focus();
    await action.press("Shift+Tab");
    await expect(message).toBeFocused();
    await message.press("End");
    await expect.poll(() => message.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await message.press("Home");
    await expect.poll(() => message.evaluate(node => node.scrollTop)).toBe(0);
    await message.press("Tab");
  } else {
    await review.getByRole("button", { name: "Close", exact: true }).press("Tab");
  }
  await expect(action).toBeFocused();
  await action.press("ArrowDown");
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(await action.boundingBox()).toEqual(before);
  expect(await action.evaluate(node => {
    const box = node.getBoundingClientRect();
    const row = node.closest("[role=alert]")?.getBoundingClientRect();
    return row && node.matches(":focus-visible") && getComputedStyle(node).outlineWidth === "2px"
      && box.top >= row.top + 3 && box.bottom <= row.bottom - 3 && box.right <= row.right - 3;
  })).toBe(true);
}

for (const viewport of [{ width: 1024, height: 700 }, { width: 512, height: 420 }]) {
  for (const story of ["conflict", "refreshing", "unlisted", "second", "conflict-stale"] as const) {
    test(`review keeps Discard visible during an address conflict: ${story} at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(`run-panel/review-notice/${story}`);
      const review = page.getByRole("dialog", { name: "Review records" });
      const record = story === "second" ? 2 : 1;
      const refreshing = story === "refreshing" || story === "unlisted";
      await expect(review.getByText("Refreshing", { exact: true })).toHaveCount(refreshing ? 1 : 0);
      if (story !== "unlisted") {
        await expect(review.getByRole("region", { name: "Record 1" }).getByText(instruction)).toBeVisible();
        if (record === 2) await expect(review.getByRole("region", { name: "Record 2" }).getByText(instruction)).toBeVisible();
      }
      const stale = story === "conflict-stale";
      await expect(review.getByText("Refresh failed", { exact: true })).toHaveCount(stale ? 1 : 0);
      const scrolls = viewport.width === 512;
      const checkTop = await watchListTop(review);
      await checkConflict(review, record, scrolls);
      await checkTop();
      await review.getByRole("button", { name: "Full screen", exact: true }).nth(record - 1).click();
      await expect(review.getByLabel("Record review cards")).toBeHidden();
      const exit = review.getByRole("button", { name: "Exit full screen" });
      await expect(exit).toBeFocused();
      await checkConflict(review, record, scrolls);
      await exit.click();
      const checkRecovery = await watchListTop(review);
      const action = review.getByRole("button", { name: "Discard changes", exact: true });
      await action.click();
      await expect(action).toHaveCount(0);
      await checkRecovery();
    });
  }
}

const WIDTHS = [1024, 1280, 1440] as const;
const STATES = ["refreshing", "refresh-failed", "refresh-retrying", "evidence-missing", "unconfirmed", "replaying", "refresh-failed-unconfirmed", "all-notices"] as const;
const NOTICES = [["refresh-failed-unconfirmed", "Could not load logs"], ["all-notices", "Decision details unavailable"], ["all-notices", "Answer not confirmed yet"]] as const;
const CONTROLS = ["Back to Emergency Contact batch", "Pause Alex Morgan", "Stop Alex Morgan", "Search logs", "More actions"] as const;

async function controlsAt(page: Page) {
  const boxes: Record<string, unknown> = {};
  for (const name of CONTROLS) boxes[name] = await page.getByRole("button", { name, exact: true }).boundingBox();
  return boxes;
}

for (const width of WIDTHS) {
  test(`the run header keeps its controls in place in every state at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/loaded");
    const still = await controlsAt(page);
    const title = page.getByRole("heading", { name: "Alex Morgan" });
    expect((await title.boundingBox())?.width, "the name keeps a readable width").toBeGreaterThanOrEqual(64);
    const header = page.locator("header", { has: title });
    expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth), "every control is inside the panel").toBe(true);
    for (const state of STATES) {
      await mount(`run-panel/member/${state}`);
      expect(await controlsAt(page), state).toEqual(still);
    }
  });

  test(`every notice reads without hovering at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    for (const [state, words] of NOTICES) {
      await mount(`run-panel/member/${state}`);
      const notice = page.getByText(words, { exact: true });
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth || getComputedStyle(node).display === "inline"), words).toBe(true);
    }
  });

  test(`logs that could not load show one message and no line or step at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    const lines = page.locator("[aria-label='Run logs']");
    const steps = page.locator("nav[aria-label='Run timeline']");
    const height = () => lines.evaluate(node => node.getBoundingClientRect().height);
    const notice = page.getByRole("alert").filter({ hasText: "Could not load logs" });
    await mount("run-panel/member/loaded");
    const [header, panel, reading] = [page.locator("header", { has: page.getByRole("heading", { name: "Alex Morgan" }) }), await lines.boundingBox(), await height()];
    await mount("run-panel/member/refresh-failed");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: /^(Retry|Refresh)$/u })).toHaveCount(0);
    await expect(lines).toBeHidden();
    await expect(steps).toBeHidden();
    await expect(page.getByRole("button", { name: "Jump to latest", exact: true })).toBeHidden();
    expect((await header.boundingBox())?.height, "the header stays one line").toBeLessThanOrEqual(45);
    const alone = await notice.boundingBox();
    expect(Math.abs(alone!.x + alone!.width / 2 - panel!.x - panel!.width / 2), "centered in the log area").toBeLessThanOrEqual(1);
    const [head, whole] = [await header.boundingBox(), await page.getByRole("region", { name: "Selected run logs", exact: true }).boundingBox()];
    const middle = (head!.y + head!.height + whole!.y + whole!.height) / 2;
    expect(Math.abs(alone!.y + alone!.height / 2 - middle), "in the middle between the header and the end of the panel").toBeLessThanOrEqual(1);
    expect(await height(), "the hidden lines keep their size, so the reading position holds").toBe(reading);
    await mount("run-panel/member/refresh-retrying");
    expect(await notice.boundingBox(), "Relay reads the logs again").toEqual(alone);
    await mount("run-panel/member/refresh-failed-unconfirmed");
    const replay = page.getByRole("button", { name: "Send the same answer again", exact: true });
    await expect(replay).toBeInViewport({ ratio: 1 });
    await expect(lines).toBeHidden();
    const [answer, below, line] = [await replay.boundingBox(), await notice.boundingBox(), await page.locator("[data-log-notices]").boundingBox()];
    expect(Math.abs(line!.x + line!.width - 16 - answer!.x - answer!.width), "the repeat icon stands at the far right").toBeLessThanOrEqual(1);
    expect(below!.y, "the message stands under the unconfirmed answer").toBeGreaterThanOrEqual(answer!.y + answer!.height);
    await mount("run-panel/logs/load-failed");
    const never = await notice.boundingBox();
    await mount("run-panel/logs/refresh-failed");
    expect(await notice.boundingBox(), "the same place as logs that never loaded").toEqual(never);
  });

  test(`the log lines hold still while a notice above them is already shown at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    const region = page.getByRole("region", { name: "Run logs", exact: true });
    await mount("run-panel/member/unconfirmed");
    const row = page.locator("[data-log-notices]");
    const latest = page.getByRole("button", { name: "Jump to latest", exact: true });
    await expect(latest).toBeVisible();
    const [shown, notice] = [await region.boundingBox(), await row.boundingBox()];
    await region.evaluate(node => { node.scrollTop = 200; });
    await expect(latest).toBeVisible();
    expect([await region.boundingBox(), await row.boundingBox()], "the log scrolls").toEqual([shown, notice]);
    await region.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(latest).toBeHidden();
    await expect(page.getByText("Answer not confirmed yet", { exact: true })).toBeInViewport({ ratio: 1 });
    expect(await row.boundingBox(), "the notice stays at the end of the log").toEqual(notice);
    expect((await region.boundingBox())!.y, "the log lines start at the same place").toBe(shown!.y);
    await mount("run-panel/member/replaying");
    await expect(page.getByText("Pending", { exact: true })).toBeInViewport({ ratio: 1 });
    expect([await region.boundingBox(), await row.boundingBox()], "a replay is being sent").toEqual([shown, notice]);
  });
}

test("the reason a run cannot start is on screen when its recorded steps open at the end", async ({ mount, page }) => {
  await mount("run-panel/logs/not-starting");
  await page.getByRole("region", { name: "Run logs", exact: true }).evaluate(region => { region.scrollTop = region.scrollHeight; });
  await expect(page.getByText("Add your UCPath sign-in in Settings.")).toBeInViewport({ ratio: 1 });
});

for (const [story, title] of [["pick/one-candidate", "Search results"], ["decision/pick-row", "Matching rows"]] as const) {
  test(`the time beside a pick card stands on the line of its title in ${story}`, async ({ mount, page }) => {
    await mount(`run-panel/${story}`);
    const heading = page.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    const apart = await heading.evaluate(node => {
      const baselineOf = (holder: Element) => {
        const line = document.createElement("span"), foot = document.createElement("span");
        foot.style.display = "inline-block";
        line.append(holder.lastChild ?? "", foot);
        holder.append(line);
        return foot.getBoundingClientRect().bottom;
      };
      const times = [...document.querySelectorAll("[aria-label='Run logs'] time")];
      const time = times.find(item => item.nextElementSibling?.contains(node));
      return time === undefined ? undefined : Math.abs(baselineOf(time) - baselineOf(node));
    });
    expect(apart).toBeLessThanOrEqual(0.5);
  });
}

test("an unclear answer leaves the first log line in place", async ({ mount, page }) => {
  const first = page.getByRole("region", { name: "Run logs", exact: true }).locator("time").first();
  await mount("run-panel/member/loaded");
  const strip = page.locator(".log-strip");
  const position = await strip.boundingBox();
  const before = await first.boundingBox();
  await mount("run-panel/member/unconfirmed");
  expect(await strip.boundingBox()).toEqual(position);
  expect(await first.boundingBox()).toEqual(before);
});

test("Tab reaches distant captures in both directions beyond 200 steps", async ({ mount, page }) => {
  await mount("run-panel/member/long-run");
  const region = page.getByRole("region", { name: "Run logs", exact: true });
  await expect(region.locator(".log-capture-open")).toHaveCount(1);
  await region.focus();
  await expect(region.locator(".log-capture-open")).toHaveCount(1);
  for (const [key, time] of [["Tab", "09:00:01"], ["Tab", "09:02:01"], ["Tab", "09:04:01"], ["Shift+Tab", "09:02:01"]] as const) {
    await page.keyboard.press(key);
    await expect(region.getByRole("button", { name: `Enlarge screenshot captured at ${time}` })).toBeFocused();
  }
});

test("a replay keeps keyboard focus on its notice", async ({ mount, page }) => {
  await mount("run-panel/member/replay-focus");
  await page.getByRole("button", { name: "Send the same answer again" }).press("Enter");
  await expect(page.getByText("Pending", { exact: true })).toBeVisible();
  await expect(page.locator("[data-log-notices]")).toBeFocused();
});

test("run status stands beside the title without a frame", async ({ mount, page }) => {
  await mount("run-panel/header/done");
  const status = page.locator("header h2 + .log-status > span:has(> .ds-table-dot)");
  await expect(status.getByText("Done", { exact: true })).toBeVisible();
  await expect(status).toHaveCSS("border-top-width", "0px");
  await expect(status).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const dot = status.locator('.ds-table-dot > [role="img"][aria-label="Done"]');
  await expect(dot).toBeVisible();
  await expect(dot).toHaveCSS("width", "6px");
});

test("opening search leaves the log lines in place", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mount("run-panel/log-header/default");
  const first = page.getByRole("region", { name: "Run logs", exact: true }).locator("time").first();
  const before = await first.boundingBox();
  await page.getByRole("button", { name: "Search logs" }).click();
  await expect(page.getByRole("searchbox", { name: "Search logs" })).toBeFocused();
  expect(await first.boundingBox()).toEqual(before);
});

test("checking a save in full screen returns focus to Exit full screen", async ({ mount, page }) => {
  await mount("run-panel/review-notice/refresh-failed");
  await page.getByRole("button", { name: "Full screen", exact: true }).first().click();
  const check = page.getByRole("button", { name: "Check result" });
  await check.press("Enter");
  await expect(check).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Exit full screen" })).toBeFocused();
});

test("reverse entry reaches the last screenshot before any forward traversal", async ({ mount, page }) => {
  await mount("run-panel/member/long-run");
  await expect(page.locator(".log-capture-open")).toHaveCount(1);
  await page.evaluate(() => {
    const next = document.createElement("button");
    next.textContent = "After Logs";
    next.style.position = "fixed";
    document.body.append(next);
    next.focus();
  });
  await page.keyboard.press("Shift+Tab");
  const last = page.getByRole("button", { name: "Enlarge screenshot captured at 09:04:01" });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
});

test("step 201 keeps the focused capture and its line in place", async ({ mount, page }) => {
  await mount("run-panel/member/before-append");
  const capture = page.getByRole("button", { name: "Enlarge screenshot captured at 09:02:01" });
  await capture.focus();
  await expect(capture).toBeInViewport();
  const before = await capture.boundingBox();
  await page.evaluate(() => {
    const render: unknown = Reflect.get(window, "mount");
    if (typeof render !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(render, window, [{ story: "run-panel/member/after-append" }]);
  });
  await expect(page.getByRole("heading", { name: "Read record 201" })).toBeAttached();
  await expect(capture).toBeFocused();
  expect(await capture.boundingBox()).toEqual(before);
});
