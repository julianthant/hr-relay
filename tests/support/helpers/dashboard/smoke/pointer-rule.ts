import type { Page } from "@playwright/test";

export const wrongPointers = (page: Page, controls: string) => page.evaluate(selector => [...document.querySelectorAll(selector)]
  .filter(element => getComputedStyle(element).cursor !== (element.matches(":disabled, [aria-disabled=true]") ? "default" : "pointer"))
  .map(element => element.getAttribute("aria-label") ?? element.textContent), controls);
