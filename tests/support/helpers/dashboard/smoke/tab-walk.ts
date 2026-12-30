import type { StateRuleContext } from "./state-rules.js";
import type { Page } from "@playwright/test";

export interface FocusProbeControl {
  readonly index: string;
  readonly label: string;
  readonly composite: boolean;
  readonly radios: string | null;
}

export interface FocusStop {
  readonly index: string | null;
  readonly nowhere: boolean;
  readonly guard: boolean;
  readonly ring: boolean;
  readonly element: string;
  readonly tabStops: number;
}

const FOCUS_GUARD_LIMIT_MS = 1_000;

export type ReadFocus = (index?: string) => Promise<FocusStop>;

async function pressArrow(page: Page, read: ReadFocus, key: string, before: string | null) {
  await page.keyboard.press(key);
  let moved = await read();
  for (let waited = 0; waited < 10 && moved.index === before; waited += 1) {
    await page.waitForTimeout(20);
    moved = await read();
  }
  return moved;
}

async function walkWidget(page: Page, read: ReadFocus, members: readonly FocusProbeControl[], rings: Map<string, boolean>) {
  let remaining = members.length * 2;
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft"]) {
    const seen = new Set(key === "ArrowLeft" ? [] : rings.keys());
    for (let moves = 0; moves < members.length && remaining > 0; moves += 1) {
      const before = (await read()).index;
      if (key === "ArrowLeft" && !members.some(member => Number(member.index) < Number(before) && !rings.has(member.index))) break;
      remaining -= 1;
      const moved = await pressArrow(page, read, key, before);
      if (moved.index === null || moved.index === before || seen.has(moved.index)) break;
      seen.add(moved.index);
      if (!rings.has(moved.index)) rings.set(moved.index, moved.ring);
    }
  }
}

function segmentSteps() {
  let last: string | null = null;
  let taken = 0;
  return ({ index, tabStops }: FocusStop) => {
    taken = index !== null && index === last ? taken + 1 : 1;
    last = index;
    return taken > 1 && taken <= tabStops;
  };
}

function focusLeftGuard(page: Page): Promise<boolean> {
  return page.waitForFunction(() => document.activeElement?.hasAttribute("data-radix-focus-guard") !== true, undefined, { timeout: FOCUS_GUARD_LIMIT_MS })
    .then(() => true, () => false);
}

export async function walkTabs({ page, recordTabStop }: StateRuleContext, controls: readonly FocusProbeControl[], read: ReadFocus) {
  const rings = new Map<string, boolean>();
  const tabStops = new Set<string>();
  const byIndex = new Map(controls.map(control => [control.index, control]));
  const members = controls.filter(control => control.composite);
  let wrapped = false;
  let guardsStay = false;
  let lastTabIndex: number | undefined;
  const insideField = segmentSteps();
  const droppedFocus = (tabIndex: number) => wrapped && tabStops.size === 0 && lastTabIndex !== undefined && tabIndex > lastTabIndex;
  const record = (stop: FocusStop) => {
    const control = stop.index === null ? undefined : byIndex.get(stop.index);
    recordTabStop?.(control === undefined ? stop.element : `${stop.element} ${control.label.replace(/\s+/gu, " ")}`);
    return control;
  };
  for (let presses = 0; presses < controls.length * 2 + 20 && rings.size < controls.length; presses += 1) {
    await page.keyboard.press("Tab");
    const stop = await read();
    const control = record(stop);
    if (stop.guard && !guardsStay) guardsStay = !await focusLeftGuard(page);
    if (insideField(stop)) {
      presses -= 1;
      continue;
    }
    if (stop.nowhere) {
      if (wrapped) break;
      wrapped = true;
      tabStops.clear();
      continue;
    }
    if (stop.index === null) continue;
    const tabIndex = Number(stop.index);
    if (droppedFocus(tabIndex)) break;
    if (tabStops.has(stop.index)) break;
    tabStops.add(stop.index);
    lastTabIndex = tabIndex;
    if (rings.has(stop.index)) continue;
    rings.set(stop.index, stop.ring);
    if (control?.composite !== true) continue;
    await walkWidget(page, read, members, rings);
  }
  return rings;
}
