import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const viewport of [{ width: 1280, height: 720 }, { width: 1024, height: 720 }]) {
  test(`Explorer names its run options without a visible title at ${viewport.width}px`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount("explorer/load/ready");
    const options = page.getByRole("region", { name: "Run options", exact: true });
    const title = options.getByRole("heading", { name: "Run options", level: 2, exact: true });
    expect(await title.evaluate(node => [node.clientWidth, node.clientHeight])).toEqual([1, 1]);
    const above = await options.evaluate(node => {
      const tops = [...node.querySelectorAll('[id^="option-"]')].map(label => label.getBoundingClientRect().top);
      return Math.min(...tops) - node.getBoundingClientRect().top;
    });
    expect(above).toBeLessThanOrEqual(1);
  });
}
