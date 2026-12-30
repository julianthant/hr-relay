import type { Page } from "@playwright/test";

export const wrongPointers = (page: Page, controls: string) => page.locator(controls).evaluateAll(found => found
  .filter(element => getComputedStyle(element).cursor !== (element.matches(":disabled, [aria-disabled=true]") ? "default" : "pointer"))
  .map(element => element.getAttribute("aria-label") ?? element.textContent));
