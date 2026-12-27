import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { popupStop, walkPopup } from "../support/helpers/dashboard/smoke/popup-focus.js";
import { STATE_RULE_NAMES } from "../support/helpers/dashboard/smoke/state-rule-limits.js";
import { STATE_RULES } from "../support/helpers/dashboard/smoke/state-rules.js";
import { RULE_PROBES, type RuleProbe } from "../support/helpers/dashboard/smoke/stories/rule-probe-stories.js";

const probes: readonly [string, RuleProbe][] = Object.entries(RULE_PROBES);

for (const [name, { story, finds, clean = [], atBothDesktopWidths }] of probes) {
  for (const viewport of atBothDesktopWidths === true ? DESKTOP_VIEWPORTS : [undefined]) {
    const size = viewport === undefined ? "" : ` at ${String(viewport.width)}x${String(viewport.height)}`;
    test(`${name}: ${story.title}${size}`, async ({ mount, page, diagnostics }) => {
      if (viewport !== undefined) await page.setViewportSize(viewport);
      const id = `probe/rule/${name}`;
      await mount(id);
      await expect(page.locator(story.ready ?? "[data-app-root]").first()).toBeVisible();
      const context = { page, storyId: id, story, diagnostics, dialogShapes: new Map() };
      for (const rule of STATE_RULE_NAMES) {
        const expected = finds[rule] ?? [];
        if (expected.length === 0 && !clean.includes(rule)) continue;
        const found = (await STATE_RULES[rule].check(context)).join("\n");
        if (clean.includes(rule)) expect(found, `${rule} reports nothing here`).toBe("");
        for (const pattern of expected) expect(found, `${rule} reports the planted violation`).toMatch(pattern);
      }
      await expect(page.locator(story.ready ?? "[data-app-root]").first(), "the state held through the checks").toBeVisible();
    });
  }
}

test("grid arrows follow live focus without repeating appearance samples before a press", async ({ page }) => {
  await page.setContent('<button data-state-rule-trigger>Dates</button>'
    + '<div id="dates" role="grid" data-state-rule-popup tabindex="0" aria-activedescendant="last">'
    + '<span id="first" data-state-rule-control="0">First</span><span id="last" data-state-rule-control="1">Last</span></div>');
  const tools = await page.evaluateHandle(() => {
    const grid = document.querySelector<HTMLElement>('[role="grid"]')!;
    grid.focus();
    grid.onkeydown = event => {
      if (event.key === "Escape") {
        grid.remove();
        document.querySelector("button")!.focus();
      } else {
        grid.setAttribute("aria-activedescendant", event.key === "ArrowLeft" ? "first" : "last");
      }
    };
    return { look: (element: Element) => [String(element.id === grid.getAttribute("aria-activedescendant"))] };
  });
  const samples: (string | null)[] = [];
  const read = async (sample = false) => {
    const stop = await tools.evaluate(popupStop, sample);
    samples.push(stop.index);
    if (samples.length === 2) await page.locator("#dates").evaluate(grid => grid.setAttribute("aria-activedescendant", "last"));
    return stop;
  };
  const found: string[] = [];
  const rings = new Map<string, boolean>();
  try {
    await walkPopup({ page, read, rings, count: 2 }, { grid: true, nested: false, id: "dates" }, found);
    expect(found).toEqual([]);
    expect(samples).toEqual(["1", "0", "0", "1", "1"]);
    expect([...rings]).toEqual([["0", true], ["1", true]]);
  } finally {
    await tools.dispose();
  }
});
