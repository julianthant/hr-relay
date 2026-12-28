import type { Locator } from "@playwright/test";
import { expect } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

export async function expectCardEdge(control: Locator) {
  await expect(control).toHaveCSS("border-color", "rgb(42, 42, 47)");
  await expect(control).toHaveCSS("border-width", "1px");
  await expect(control).toHaveCSS("box-shadow", "none");
}

export async function expectHireOptions(options: Locator) {
  await options.evaluate(node => {
    node.style.width = "828px";
  });
  await expect(options).toHaveCSS("width", "828px");
  for (const label of ["Create or reuse the I-9 record", "File and verify the UCPath hire"]) {
    const text = options.getByText(label, { exact: true });
    await expect(text).toBeVisible();
    await expect(text).toHaveCSS("white-space", "nowrap");
    expect(await text.evaluate(node => node.scrollWidth <= node.clientWidth && node.clientWidth === 195)).toBe(true);
    expect(await text.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect();
      const lines = [...range.getClientRects()];
      return new Set(lines.map(line => line.top)).size === 1
        && lines.every(line => line.width > 0 && line.left >= box.left && line.right <= box.right);
    })).toBe(true);
    const picker = options.getByRole("combobox", { name: `Step: ${label}`, exact: true });
    await expect(picker).toBeVisible();
    await expect(picker).toHaveText("Included");
    await expectCardEdge(picker);
  }
}
