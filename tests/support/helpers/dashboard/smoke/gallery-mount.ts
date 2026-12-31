import type { Page } from "@playwright/test";

export async function mount(page: Page, story: string, width?: number) {
  if (width !== undefined) await page.setViewportSize({ width, height: 720 });
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}
