import type { Locator } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { mount } from "../support/helpers/dashboard/smoke/gallery-mount.js";
import { SHELL_STORIES } from "../support/helpers/dashboard/smoke/stories/shell-stories.js";
import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";

async function expectReadable(card: Locator) {
  await expect(card).toBeVisible();
  await expect(card).toHaveCSS("opacity", "1");
  await expect(card.locator('[data-slot="toast-content"]')).toHaveCSS("opacity", "1");
  await expect(card).toBeInViewport({ ratio: 1 });
}

function settled(cards: Locator) {
  return expect.poll(() => cards.evaluateAll(nodes => nodes.every(node => !node.hasAttribute("data-starting-style") && node.getAnimations().length === 0))).toBe(true);
}

function watchExit(card: Locator) {
  return card.evaluateHandle(node => {
    const top = node.getBoundingClientRect().top;
    const frames: { limited: boolean; opacity: number; dy: number }[] = [];
    const observer = new MutationObserver(() => {
      if (!node.hasAttribute("data-ending-style")) return;
      observer.disconnect();
      const animations = node.getAnimations();
      for (const fraction of [0, 0.1, 0.5, 0.99]) {
        for (const animation of animations) animation.currentTime = fraction * Number(animation.effect?.getComputedTiming().duration);
        frames.push({
          limited: node.hasAttribute("data-limited"),
          opacity: Number(getComputedStyle(node).opacity),
          dy: node.getBoundingClientRect().top - top,
        });
      }
      for (const animation of animations) animation.currentTime = 0;
    });
    observer.observe(node, { attributes: true, attributeFilter: ["data-ending-style"] });
    return frames;
  });
}

for (const id of ["shell/banner/animated-outage", "shell/banner/loaded-outage"]) {
  test(`${id} reaches a readable pinned stack before catalogue capture`, async ({ page }) => {
    const story = storyOf(SHELL_STORIES, id);
    await mount(page, id);
    const cards = page.locator('[data-slot="toast"]');
    await expect(cards).toHaveCount(0);
    await story.play?.(page);
    await expect(page.locator(story.ready ?? "[data-app-root]").first()).toBeVisible();
    const shown = page.getByRole("region", { name: "Notifications" }).getByRole("status")
      .and(page.locator('[data-slot="toast"]:not([data-limited])'));
    await expect(shown).toHaveText(["Third", "Second", "Could not reach Relay, reconnecting"]);
    expect(await cards.evaluateAll(nodes => nodes.every(node => node.getAnimations({ subtree: true }).length === 0))).toBe(true);
    for (const card of await shown.all()) await expectReadable(card);
  });
}

for (const width of [1024, 1440]) {
  test(`the lifecycle warning sits at the top centre without a footer row at ${width}`, async ({ page }) => {
    await page.clock.install();
    await mount(page, "shell/banner/lifecycle", width);
    const card = page.locator('[data-ds-toast-viewport] [data-slot="toast"]');
    await expect(card).toHaveText("Reopen the app to pause or quit Relay");
    await expect(card).toHaveAttribute("role", "status");
    await expect(card).toHaveAttribute("data-type", "warning");
    await expectReadable(card);
    await settled(card);
    const box = await card.boundingBox();
    expect(box).toMatchObject({ x: (width - 400) / 2, y: 12, width: 400 });
    await expect(page.locator("[data-notice]")).toHaveCount(0);
    await expect(page.locator(".workspace-notices")).toBeHidden();
    await expect(card).not.toBeFocused();
    await page.clock.runFor(7000);
    await expectReadable(card);
  });

  for (const action of ["dismiss warning", "expire First"] as const) {
    test(`a full stack preserves the displayed slot during exit with motion on at ${width} for ${action}`, async ({ page }) => {
      const dismiss = action === "dismiss warning";
      if (!dismiss) await page.clock.install();
      await mount(page, "shell/banner/animated-outage", width);
      await expect(page.locator("html")).toHaveAttribute("data-motion", "on");
      const advance = page.getByRole("button", { name: "Advance" });
      await advance.click();
      await advance.click();
      const cards = page.locator('[data-slot="toast"]');
      const warning = cards.filter({ hasText: "Could not reach Relay" });
      const first = cards.filter({ hasText: "First" });
      await expect(cards).toHaveText(["Third", "Second", "First", "Could not reach Relay, reconnecting"]);
      if (dismiss) {
        await page.keyboard.press("F6");
        for (let index = 0; index < 3; index++) await page.keyboard.press("Tab");
        await expect(warning).toBeFocused();
        await expectReadable(warning);
      }
      await expect(first).toHaveCSS("opacity", "0");
      await settled(cards);
      if (dismiss) {
        const gap = await cards.evaluateAll(nodes => nodes[3].getBoundingClientRect().top - nodes[1].getBoundingClientRect().bottom);
        expect(gap).toBeCloseTo(8, 0);
      }
      const exiting = dismiss ? warning : first;
      const exit = await watchExit(exiting);
      if (dismiss) await page.keyboard.press("Enter");
      else await page.clock.fastForward(6000);
      await expect(exiting).toHaveCount(0);
      const frames = await exit.jsonValue();
      expect(frames).toHaveLength(4);
      expect(frames.every(frame => frame.limited === !dismiss && frame.opacity === Number(dismiss))).toBe(true);
      expect(Math.abs(frames[0].dy)).toBeLessThan(1);
      if (dismiss) {
        expect(frames[1].dy).toBeLessThan(0);
        expect(frames[2].dy).toBeLessThan(-20);
        expect(frames.every(frame => frame.dy <= 1)).toBe(true);
        await expectReadable(first);
      } else {
        expect(frames.every(frame => Math.abs(frame.dy) < 1)).toBe(true);
        await expect(warning).toHaveCSS("opacity", "1");
      }
    });
  }

  test(`the outage stays reachable in a full stack and respects a dialog at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    const advance = page.getByRole("button", { name: "Advance" });
    const details = page.getByRole("button", { name: "Details" });
    const stack = page.locator('[data-slot="toast"]:not([data-ending-style]):not([data-limited])');
    const warning = page.locator('[data-slot="toast"]', { hasText: "Could not reach Relay, reconnecting" });
    await advance.click();
    await expect(warning).toBeVisible();
    expect(await warning.locator('[data-slot="toast-title"]').evaluate(title => title.scrollWidth <= title.clientWidth)).toBe(true);
    await advance.click();
    await expect(advance).toBeFocused();
    await expect(stack).toHaveText(["Third", "Second", "Could not reach Relay, reconnecting"]);
    await details.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(warning).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(details).toBeFocused();
    await page.keyboard.press("F6");
    await page.keyboard.press("Tab");
    await expect(stack.first()).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(warning).toBeFocused();
    await expect(warning).toHaveCSS("opacity", "1");
    await expect(warning.locator('[data-slot="toast-content"]')).toHaveCSS("opacity", "1");
    await expect(warning).toBeInViewport({ ratio: 1 });
    await warning.click({ trial: true });
    await page.keyboard.press("Enter");
    await expect(warning).toHaveCount(0);
    await expect(stack.nth(1)).toBeFocused();
    await expect(stack).toHaveText(["Third", "Second", "First"]);
    await details.click();
    await page.keyboard.press("Escape");
    await expect(details).toBeFocused();
    await expect(warning).toHaveCount(0);
    await advance.click();
    await expect(stack.first()).toHaveText("Reconnected");
    await advance.click();
    await expect(stack).toHaveText(["Third", "Second", "First"]);
  });

  for (const action of ["dismiss Second", "recover"] as const) {
    test(`a full stack keeps keyboard focus on a readable card after ${action} at ${width}`, async ({ page }) => {
      await mount(page, "shell/banner/loaded-outage", width);
      const advance = page.getByRole("button", { name: "Advance" });
      const card = (title: string) => page.locator('[data-slot="toast"]', { hasText: title });
      await advance.click();
      await advance.click();
      await page.keyboard.press("F6");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(card("Second")).toBeFocused();
      if (action === "dismiss Second") {
        await page.keyboard.press("Enter");
        await expect(card("Second")).toHaveCount(0);
        await expect(card("Third")).toBeFocused();
        await expectReadable(card("Third"));
        await expectReadable(card("Could not reach Relay"));
      } else {
        await page.keyboard.press("Tab");
        await expect(card("Could not reach Relay")).toBeFocused();
        await advance.dispatchEvent("click");
        await expect(card("Could not reach Relay")).toHaveCount(0);
        await expect(card("Second")).toBeFocused();
        await expectReadable(card("Second"));
        await expectReadable(card("Reconnected"));
      }
    });
  }

  test(`a dialog leaves a new result visible without an outage at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    await page.getByRole("button", { name: "Details" }).click();
    const notify = page.getByRole("button", { name: "Notify" });
    await notify.click();
    await expectReadable(page.locator('[data-slot="toast"]', { hasText: "Report ready" }));
    await expect(notify).toBeFocused();
  });

  test(`a recovery behind a dialog leaves other feedback visible and focus inside at ${width}`, async ({ page }) => {
    await mount(page, "shell/banner/loaded-outage", width);
    const advance = page.getByRole("button", { name: "Advance" });
    await advance.click();
    await advance.click();
    await page.getByRole("button", { name: "Details" }).click();
    const result = page.locator('[data-slot="toast"]', { hasText: "Report ready" });
    const notify = page.getByRole("button", { name: "Notify" });
    await notify.click();
    await expect(notify).toBeFocused();
    await expectReadable(result);
    await expect(page.getByText("Could not reach Relay, reconnecting")).toBeHidden();
    const recover = page.getByRole("button", { name: "Recover" });
    await recover.click();
    await expect(recover).toBeFocused();
    const success = page.locator('[data-slot="toast"]', { hasText: "Reconnected" });
    await expect(success).toBeAttached();
    await expect(success).toBeHidden();
    await expectReadable(result);
    await expect(recover).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(success).toBeVisible();
    await expect(page.getByText("Could not reach Relay, reconnecting")).toHaveCount(0);
    await advance.click();
    await expect(success).toHaveCount(0);
  });
}
