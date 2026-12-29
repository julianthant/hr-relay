import type { Locator } from "@playwright/test";
import { expect } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

export async function expectCardEdge(control: Locator) {
  await expect(control).toHaveCSS("border-color", "rgb(42, 42, 47)");
  await expect(control).toHaveCSS("border-width", "1px");
  await expect(control).toHaveCSS("box-shadow", "none");
}

async function tabTo(picker: Locator) {
  await picker.focus();
  await picker.press("Shift+Tab");
  await picker.page().keyboard.press("Tab");
  await expect(picker).toBeFocused();
}

async function expectUntitledOptions(options: Locator) {
  await expect(options).toHaveAccessibleName("Run options");
  const title = options.getByRole("heading", { name: "Run options", level: 2, exact: true });
  expect(await title.evaluate(node => [node.clientWidth, node.clientHeight])).toEqual([1, 1]);
  expect(await options.evaluate(node => {
    const tops = [...node.querySelectorAll('[id^="option-"]')].map(label => label.getBoundingClientRect().top);
    return Math.min(...tops) - node.getBoundingClientRect().top;
  })).toBe(0);
}

export async function expectHireOptions(options: Locator) {
  await expectUntitledOptions(options);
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
    await expect(picker).toHaveAttribute("data-value", "run");
    await expect(text).toHaveJSProperty("tabIndex", -1);
    await tabTo(picker);
    await expect(options.page().getByRole("tooltip", { name: label, exact: true })).toHaveCount(0);
    await picker.press("Tab");
  }
  await expectClippedOption(options);
}

async function expectClippedOption(options: Locator) {
  await options.evaluate(node => {
    node.style.width = "608px";
  });
  const label = "File and verify the UCPath hire";
  const text = options.getByText(label, { exact: true });
  const picker = options.getByRole("combobox", { name: `Step: ${label}`, exact: true });
  const tip = options.page().getByRole("tooltip", { name: label, exact: true });
  await expect(text).toHaveCSS("white-space", "nowrap");
  expect(await text.evaluate(node => node.scrollWidth > node.clientWidth && node.scrollHeight === node.clientHeight)).toBe(true);
  const popup = options.page().locator(".ds-tooltip").filter({ hasText: label });
  await text.hover();
  await expect(popup).toBeVisible();
  await expect(tip).toBeVisible();
  await options.page().mouse.move(1, 1);
  await expect(tip).toHaveCount(0);
  await tabTo(picker);
  await expect(tip).toBeVisible();
  await expect(popup).toBeVisible();
  expect(await popup.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
  await picker.press("Escape");
  await expect(tip).toHaveCount(0);
  await expect(picker).toBeFocused();
  await expect(picker).toHaveText("Included");
  await expect(picker).toHaveAttribute("data-value", "run");
  await tabTo(picker);
  await expect(tip).toBeVisible();
  await picker.press("Tab");
  await expect(tip).toHaveCount(0);
}
