import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, it, onTestFinished } from "vitest";
import { DateInput, DateRangeInput } from "../../../../src/dashboard/ds/primitives/primitives-date.js";

const css = (path: string) => readFileSync(resolve(path), "utf8");
const heroui = css("node_modules/@heroui/styles/dist/heroui.min.css");
const relay = ["tokens.css", "hub-theme.css"].map(file => css(`src/dashboard/ds/theme/${file}`)).join("\n");
const colors = ":root { --ui-selected: rgb(9, 8, 7); --ui-stroke-control: rgb(6, 5, 4); --ui-info: rgb(3, 2, 1); }";
const keep = () => undefined;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(() => browser.close());

async function drawn(field: ReactElement) {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  onTestFinished(() => page.close());
  await page.setContent(`<!doctype html><html data-hub data-hub-input="pointer"><head><style>${heroui}</style><style>${relay}${colors}</style></head>
    <body><div style="display:grid;width:240px">${renderToStaticMarkup(field)}</div></body></html>`);
  return page;
}

const effective = (disabled = false) =>
  createElement(DateInput, { label: "Effective date", value: "2026-10-19", onChange: keep, disabled });

async function pressed(field: ReactElement) {
  const page = await drawn(field);
  return page.locator(".date-input-group").evaluateAll(groups => groups.map(group => {
    const { left, right, top, width, height } = group.getBoundingClientRect();
    const at = (x: number, y = top + height / 2) => {
      const part = document.elementFromPoint(x, y)?.closest("button, [role=spinbutton]");
      return part?.getAttribute("data-type") ?? part?.getAttribute("aria-label") ?? "nothing";
    };
    const parts = [...group.querySelectorAll(".date-input-group__segment")].map(part => part.getBoundingClientRect());
    const end = Math.max(...parts.map(part => part.right));
    return {
      parts: parts.map(part => at((part.left + part.right) / 2)),
      space: [at(left + 4), at(end + 3), at(right - 4), at(left + width / 2, top + 2)],
    };
  }));
}

function opening(calendar: string) {
  return { parts: ["month", calendar, "day", calendar, "year"], space: [calendar, calendar, calendar, calendar] };
}

it("opens the calendar from everything in an enabled date field except its month, day and year", async () => {
  assert.deepEqual(await pressed(effective()), [opening("Choose effective date")]);
  assert.deepEqual(await pressed(effective(true)), [{ ...opening("nothing"), parts: Array.from({ length: 5 }, () => "nothing") }]);
});

it("opens each end of a date range from everything except its month, day and year", async () => {
  const range = createElement(DateRangeInput, { label: "Report dates", value: { from: "2026-10-19", to: "2026-10-20" }, onChange: keep });
  assert.deepEqual(await pressed(range), [opening("Choose start date range"), opening("Choose end date range")]);
});

const looks = (page: Page) => page.locator(".date-input-group, .date-picker__trigger").evaluateAll(parts => parts.map(part => {
  const { borderTopWidth, borderTopColor, outlineStyle, boxShadow } = getComputedStyle(part);
  return { border: borderTopWidth === "0px" ? "none" : `${borderTopWidth} ${borderTopColor}`, outlineStyle, boxShadow };
}));

function quiet(edge: string) {
  return [
    { border: `1px ${edge}`, outlineStyle: "none", boxShadow: "none" },
    { border: "none", outlineStyle: "none", boxShadow: "none" },
  ];
}

it("keeps one border on the date field and no fill or ring on its calendar button under the pointer", async () => {
  const page = await drawn(effective());
  const button = page.getByRole("button", { name: "Choose effective date" });
  await button.hover();
  assert.deepEqual(await looks(page), quiet("rgb(6, 5, 4)"));
  await button.evaluate(element => {
    element.setAttribute("data-focused", "true");
    element.setAttribute("data-focus-visible", "true");
    element.focus();
  });
  assert.deepEqual(await looks(page), quiet("rgb(3, 2, 1)"));
  assert.equal(await button.evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
});
