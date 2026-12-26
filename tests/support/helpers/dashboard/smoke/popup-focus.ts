import type { Page } from "@playwright/test";

export function markPopup() {
  const links = [...document.querySelectorAll<HTMLElement>("[aria-controls]")].flatMap(trigger => {
    const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    if (!panel?.matches('[role="menu"], [role="listbox"], [role="grid"], [role="dialog"]:has([role="grid"])')) return [];
    if (!panel.checkVisibility() || panel.closest('[data-closed], [aria-hidden="true"], [inert]')) return [];
    if (!trigger.matches('[aria-expanded="true"], [data-popup-open], [role^="menuitem"][aria-haspopup="menu"]')) return [];
    return [{ trigger, panel }];
  });
  const leaf = links.find(({ panel }) => !links.some(link => panel.contains(link.trigger)));
  if (!leaf) return null;
  const { trigger, panel } = leaf;
  const wrapper = panel.parentElement;
  const scope = wrapper?.matches('[role="presentation"][tabindex]') ? wrapper : panel;
  const active = document.activeElement;
  const target = document.getElementById(active?.getAttribute("aria-activedescendant") ?? "") ?? active;
  if (target && scope.contains(target)) target.setAttribute("data-state-rule-initial", "");
  scope.setAttribute("data-state-rule-popup", "");
  trigger.setAttribute("data-state-rule-trigger", "");
  const grid = panel.matches('[role="grid"]') || panel.querySelector('[role="grid"]') !== null;
  return { grid, nested: trigger.matches('[role^="menuitem"]'), id: panel.id };
}

type Popup = NonNullable<ReturnType<typeof markPopup>>;

export function popupStop({ look }: { look: (element: Element) => string }) {
  const scope = document.querySelector("[data-state-rule-popup]");
  const active = document.activeElement;
  const target = document.getElementById(active?.getAttribute("aria-activedescendant") ?? "") ?? active;
  const inside = () => scope?.checkVisibility() && (scope.contains(active) || active?.matches('[data-state-rule-trigger][role="combobox"]'));
  const index = target?.getAttribute("data-state-rule-control") ?? null;
  const ring = target !== null && index !== null && look(target) !== target.getAttribute("data-state-rule-look");
  const initial = scope?.querySelector("[data-state-rule-initial]");
  const changed = () => {
    if (!initial || initial === target || look(initial) === initial.getAttribute("data-state-rule-look")) return null;
    return initial.getAttribute("data-state-rule-control");
  };
  return {
    index, ring, lost: !inside(), initial: changed(),
    field: active?.matches('input, textarea') === true,
    grid: Boolean(target?.closest('[role="grid"]')),
  };
}

type Stop = ReturnType<typeof popupStop>;
type Read = () => Promise<Stop>;

interface Walk {
  page: Page;
  read: Read;
  rings: Map<string, boolean>;
  count: number;
}

function record(walk: Walk, stop: Stop) {
  if (stop.lost) return;
  if (stop.initial !== null) walk.rings.set(stop.initial, true);
  if (stop.index !== null && !walk.rings.get(stop.index)) walk.rings.set(stop.index, stop.ring);
}

async function press(walk: Walk, key: string) {
  await walk.page.keyboard.press(key);
  const stop = await walk.read();
  record(walk, stop);
  return stop;
}

async function sweep(walk: Walk, key: string) {
  const seen = new Set<string | null>();
  for (let step = 0; step <= walk.count; step += 1) {
    const stop = await press(walk, key);
    if (stop.lost || seen.has(stop.index)) return stop;
    seen.add(stop.index);
    if (walk.rings.size === walk.count && [...walk.rings.values()].every(Boolean)) return stop;
  }
  return walk.read();
}

async function walkGrid(walk: Walk) {
  const sizes = await walk.page.evaluate(() => {
    const controls = [...document.querySelectorAll<HTMLElement>("[data-state-rule-control]")];
    const cells = controls.filter(element => element.closest('[role="grid"]'));
    const first = controls.indexOf(cells[0]);
    const before = controls.slice(0, first).filter(element => element.tabIndex >= 0).length;
    const after = controls.slice(first + cells.length).filter(element => element.tabIndex >= 0).length;
    return { before, after, first: String(first), last: String(first + cells.length - 1), cells: cells.length };
  });
  for (let step = 0; step < sizes.before; step += 1) {
    if ((await press(walk, "Shift+Tab")).lost) return;
  }
  for (let step = 0; step < sizes.before; step += 1) {
    if ((await press(walk, "Tab")).lost) return;
  }
  for (const [key, end] of [["ArrowLeft", sizes.first], ["ArrowRight", sizes.last]]) {
    for (let step = 0; step < sizes.cells; step += 1) {
      const stop = await walk.read();
      if (!stop.grid || stop.index === end) break;
      if ((await press(walk, key)).lost) return;
    }
  }
  for (let step = 0; step < sizes.after; step += 1) {
    if ((await press(walk, "Tab")).lost) return;
  }
}

async function walkList(walk: Walk, start: Stop) {
  const fieldActions = await walk.page.evaluate(() => {
    const field = document.activeElement;
    if (!field?.closest("[data-state-rule-popup]")) return 0;
    return [...document.querySelectorAll<HTMLElement>("[data-state-rule-control]")].filter(element =>
      element.tabIndex >= 0 && element.matches("button:not([role])") && (field.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).length;
  });
  if (start.field) {
    for (let step = 0; step < fieldActions; step += 1) {
      if ((await press(walk, "Tab")).lost) return;
    }
    for (let step = 0; step < fieldActions; step += 1) {
      if ((await press(walk, "Shift+Tab")).lost) return;
    }
  }
  if ((await press(walk, "Home")).lost) return;
  if ((await sweep(walk, "ArrowDown")).lost) return;
  if ((await press(walk, "End")).lost) return;
  await sweep(walk, "ArrowUp");
}

async function closePopup(page: Page, key: string) {
  await page.keyboard.press(key);
  return page.waitForFunction(() => {
    const panel = document.querySelector("[data-state-rule-popup]");
    return !panel?.checkVisibility() && document.activeElement?.hasAttribute("data-state-rule-trigger");
  }, undefined, { timeout: 1_000 }).then(() => true, () => false);
}

async function checkSubmenu(page: Page, popup: Popup, found: string[]) {
  await page.keyboard.press("ArrowRight");
  const entered = await page.waitForFunction(id => {
    const trigger = document.querySelector("[data-state-rule-trigger]");
    const panel = document.getElementById(trigger?.getAttribute("aria-controls") ?? id);
    if (!panel?.contains(document.activeElement)) return false;
    panel.setAttribute("data-state-rule-popup", "");
    return true;
  }, popup.id, { timeout: 1_000 }).then(() => true, () => false);
  if (!entered) {
    found.push("ArrowRight did not enter the submenu");
    return false;
  }
  const key = popup.grid ? "Escape" : "ArrowLeft";
  if (await closePopup(page, key)) return true;
  found.push(`${key} did not leave the submenu`);
  return false;
}

export async function walkPopup(walk: Walk, popup: Popup, found: string[]) {
  const start = await walk.read();
  record(walk, start);
  if (!start.lost) {
    if (popup.grid) await walkGrid(walk);
    else await walkList(walk, start);
  }
  if (start.lost || (await walk.read()).lost) found.push("the popup lost focus");
  const returned = await closePopup(walk.page, "Escape");
  if (!returned) {
    found.push("Escape did not return focus to the popup trigger");
    return false;
  }
  const { initial } = await walk.read();
  if (initial !== null) walk.rings.set(initial, true);
  return !popup.nested || checkSubmenu(walk.page, popup, found);
}
