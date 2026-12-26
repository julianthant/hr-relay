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
  const passive = (shell: HTMLElement) => {
    if (!shell.matches('div[data-base-ui-focusable][tabindex="-1"]') || shell.children.length !== 1) return false;
    if (shell.matches("[aria-label], [aria-labelledby], [title], [draggable], [aria-haspopup], [aria-pressed], [aria-expanded]") || shell.isContentEditable) return false;
    if ([shell.onclick, shell.onpointerdown, shell.onmousedown, shell.ondblclick, shell.onkeyup].some(Boolean)) return false;
    const style = getComputedStyle(shell);
    if (style.padding !== "0px" || style.borderWidth !== "0px" || getComputedStyle(shell.children[0]).pointerEvents === "none") return false;
    const box = shell.getBoundingClientRect();
    const inner = shell.children[0].getBoundingClientRect();
    return box.x === inner.x && box.y === inner.y && box.width === inner.width && box.height === inner.height;
  };
  const presentation = scope !== panel && panel.matches('[role="listbox"], [role="menu"]') && !scope.onkeydown;
  const calendar = scope === panel && panel.matches('[role="menu"]:has([role="grid"] [role="button"])');
  if ((presentation || calendar) && passive(scope)) scope.setAttribute("data-state-rule-shell", "");
  scope.setAttribute("data-state-rule-popup", "");
  trigger.setAttribute("data-state-rule-trigger", "");
  const grid = panel.matches('[role="grid"]') || panel.querySelector('[role="grid"]') !== null;
  return { grid, nested: trigger.matches('[role^="menuitem"]'), id: panel.id };
}

type Popup = NonNullable<ReturnType<typeof markPopup>>;

export function popupStop({ look, beforeEntry }: { look: (element: Element) => string; beforeEntry: WeakMap<Element, string> }) {
  const scope = document.querySelector("[data-state-rule-popup]");
  const active = document.activeElement;
  const focused = () => {
    const id = active?.getAttribute("aria-activedescendant");
    if (!active || !id) return active;
    if (!active.matches('[role="combobox"], [role="listbox"], [role="grid"], [role="tree"], [role="menu"], [role="treegrid"]')) return null;
    const target = document.getElementById(id);
    if (!target || !scope?.contains(target)) return null;
    const controlled = document.getElementById(active.getAttribute("aria-controls") ?? "");
    return active.contains(target) || controlled?.contains(target) ? target : null;
  };
  const target = focused();
  const inside = () => scope?.contains(active) || active?.matches('[data-state-rule-trigger][role="combobox"]');
  const visible = (element: Element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !element.closest("[data-closed], [inert], [aria-hidden=true]");
  const controls = [...document.querySelectorAll("[data-state-rule-control]")].filter(visible);
  const index = target?.getAttribute("data-state-rule-control") ?? null;
  const appearances = controls.map(element => ({ index: element.getAttribute("data-state-rule-control")!, look: look(element) }));
  return {
    index, appearances, single: target && controls.length === 1 ? beforeEntry.get(target) : undefined,
    lost: !inside() || !target || !visible(target),
    field: active?.matches("input, textarea") === true,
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

interface KeyboardWalk extends Walk {
  initial: string | null;
  resting: Map<string, string>;
  focused: Map<string, string>;
}

function record(walk: KeyboardWalk, stop: Stop) {
  if (stop.lost) return;
  if (walk.initial !== stop.index) walk.initial = null;
  const current = stop.appearances.find(item => item.index === stop.index);
  const others = stop.appearances.filter(item => item !== current);
  for (const item of others) {
    walk.resting.set(item.index, item.look);
    const previous = walk.focused.get(item.index);
    if (previous !== undefined && previous !== item.look) walk.rings.set(item.index, true);
  }
  if (!current || current.index === walk.initial) return;
  if (!walk.rings.has(current.index)) walk.rings.set(current.index, false);
  if (others.some(item => item.look === current.look)) return;
  walk.focused.set(current.index, current.look);
  const resting = stop.single ?? walk.resting.get(current.index);
  if (resting !== undefined && resting !== current.look) walk.rings.set(current.index, true);
}

async function press(walk: KeyboardWalk, key: string) {
  await walk.page.keyboard.press(key);
  const stop = await walk.read();
  record(walk, stop);
  return stop;
}

async function sweep(walk: KeyboardWalk, key: string) {
  const seen = new Set<string | null>();
  for (let step = 0; step <= walk.count; step += 1) {
    const stop = await press(walk, key);
    if (stop.lost || seen.has(stop.index)) return stop;
    seen.add(stop.index);
    if (walk.rings.size === walk.count && [...walk.rings.values()].every(Boolean)) return stop;
  }
  return walk.read();
}

async function walkGrid(walk: KeyboardWalk) {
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

async function walkList(walk: KeyboardWalk, start: Stop) {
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

async function checkSubmenu(walk: KeyboardWalk, popup: Popup, found: string[]) {
  const { page } = walk;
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
  if (walk.count === 1) record(walk, await walk.read());
  const key = popup.grid ? "Escape" : "ArrowLeft";
  if (await closePopup(page, key)) return true;
  found.push(`${key} did not leave the submenu`);
  return false;
}

export async function walkPopup(input: Walk, popup: Popup, found: string[]) {
  const start = await input.read();
  const initial = !popup.grid && !start.field && input.count > 1 ? start.index : null;
  const walk: KeyboardWalk = { ...input, initial, resting: new Map(), focused: new Map() };
  if (!start.lost) {
    if (popup.grid) await walkGrid(walk);
    else await walkList(walk, start);
  }
  if (start.lost || (await walk.read()).lost) found.push("the popup lost focus");
  const returned = await closePopup(walk.page, "Escape");
  if (!returned) {
    found.push("Escape did not return focus to the popup trigger");
    return walk.page.evaluate(() => !document.querySelector("[data-state-rule-popup]")?.checkVisibility());
  }
  return !popup.nested || checkSubmenu(walk, popup, found);
}
