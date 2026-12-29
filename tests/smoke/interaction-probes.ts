import { expect, type Locator, type Page } from "@playwright/test";

export async function primeSettings(surface: string, page: Page, control: Locator, content: Locator) {
  if (surface === "warm Settings") {
    await control.click();
    await expect(content).toBeVisible();
    await page.getByRole("button", { name: /^(Back to dashboard|Back to app, Close settings)$/ }).click();
    await expect(content).toBeHidden();
  }
}

export async function tryDisabledLink(openRuns: Locator) {
  return openRuns.evaluate(async link => {
    const url = location.href;
    const clickedAt = performance.now();
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise<void>(resolve => {
      const finish = () => resolve();
      requestAnimationFrame(() => requestAnimationFrame(finish));
    });
    return { clickedAt, stayedOnReport: location.href === url };
  });
}

export function recordMoves(page: Page) {
  return page.evaluateHandle(() => {
    const recorded: { phase: string; below: number; above: number; overPanel: boolean }[] = [];
    const entered = new WeakSet<HTMLElement>();
    document.addEventListener("transitionrun", event => {
      const toast = event.target;
      const panel = document.querySelector('[aria-label="Session Panel"]');
      if (!(toast instanceof HTMLElement) || !toast.matches('[data-slot="toast"]') || panel === null || event.propertyName !== "transform") return;
      const leaving = toast.hasAttribute("data-ending-style");
      if (!leaving && entered.has(toast)) return;
      entered.add(toast);
      const held = toast.getAnimations().map(animation => ({ animation, time: animation.currentTime, duration: Number(animation.effect?.getComputedTiming().duration ?? 0) }));
      const bottoms: number[] = [];
      for (let point = 0; point <= 10; point += 1) {
        for (const { animation, duration } of held) {
          animation.pause();
          animation.currentTime = duration * Math.min(point / 10, 0.999);
        }
        bottoms.push(toast.getBoundingClientRect().bottom);
      }
      for (const { animation, time } of held) {
        animation.currentTime = time;
        animation.play();
      }
      const rest = (leaving ? bottoms[0] : bottoms.at(-1)) ?? Number.NaN;
      recorded.push({ phase: leaving ? "exit" : "enter", below: Math.max(...bottoms) - rest, above: rest - Math.min(...bottoms), overPanel: Math.max(...bottoms) > panel.getBoundingClientRect().top });
    });
    return recorded;
  });
}
