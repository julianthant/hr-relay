import type { Page } from "@playwright/test";

export function markPopup() {
  const links = [...document.querySelectorAll<HTMLElement>("[aria-controls]")].flatMap(trigger => {
    const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    if (!panel?.matches('[role="menu"], [role="listbox"], [role="grid"], [role="dialog"]:has([role="grid"])')) return [];
    if (!panel.checkVisibility() || panel.closest('[data-closed], [aria-hidden="true"], [inert]')) return [];
    if (!trigger.matches('[aria-expanded="true"], [data-popup-open], [role^="menuitem"][aria-haspopup="menu"]')) return [];
    if (trigger.hasAttribute("data-state-rule-field") && panel.hasAttribute("data-state-rule-inline")) return [];
    return [{ trigger, panel }];
  });
  const leaf = links.find(({ panel }) => !links.some(link => panel.contains(link.trigger)));
  if (!leaf) return null;
  const { trigger, panel } = leaf;
  const wrapper = panel.parentElement;
  const scope = wrapper?.matches('[role="presentation"][tabindex]') ? wrapper : panel;
  scope.setAttribute("data-state-rule-popup", "");
  trigger.setAttribute("data-state-rule-trigger", "");
  const grid = panel.matches('[role="grid"]') || panel.querySelector('[role="grid"]') !== null;
  return { grid, nested: trigger.matches('[role^="menuitem"]'), id: panel.id };
}

export function markPopover(selector: string) {
  const stops = [...document.querySelectorAll<HTMLElement>(selector)].filter(item => item.tabIndex >= 0 && item.checkVisibility({ visibilityProperty: true })
    && !item.matches(':disabled, [aria-disabled="true"], [data-radix-focus-guard]') && !item.closest('[aria-hidden="true"], [inert]'));
  if (!stops.some(item => !item.closest("[data-radix-popper-content-wrapper], [aria-live]"))) return undefined;
  const panel = [...document.querySelectorAll('[data-radix-popper-content-wrapper] > [role="dialog"][data-state="open"]')]
    .findLast(item => stops.some(stop => item.contains(stop)));
  if (!panel) return undefined;
  panel.setAttribute("data-state-rule-popup", "");
  const trigger = panel.id ? document.querySelector(`[aria-controls="${CSS.escape(panel.id)}"][aria-expanded="true"]`) : null;
  trigger?.setAttribute("data-state-rule-trigger", "");
  return { linked: trigger !== null };
}

export function markShell() {
  const shell = document.querySelector<HTMLElement>("[data-state-rule-popup]")!;
  const trigger = document.querySelector("[data-state-rule-trigger]")!;
  const child = shell.firstElementChild;
  if (!child || shell.children.length !== 1 || !shell.matches('div[data-base-ui-focusable][tabindex="-1"]')) return;
  if ([...shell.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return;
  if (shell.matches("[title], [draggable], [aria-haspopup], [aria-pressed], [aria-expanded]") || shell.isContentEditable) return;
  const submenu = trigger.matches('[role="menuitem"][aria-haspopup="menu"]') && shell.dataset.slot === "dropdown-menu-sub-content";
  const delegatedClick = () => submenu && shell.matches('[role="menu"].queue-date-menu[aria-label="Pick a date"]')
    && shell.parentElement?.matches('[data-queue-calendar="true"]') && child.querySelector('.ds-calendar [role="grid"]')
    && trigger instanceof HTMLElement && shell.onclick === trigger.onclick;
  if (shell.onclick && !delegatedClick()) return;
  if ([shell.onpointerdown, shell.onpointerup, shell.onmousedown, shell.ondblclick, shell.onkeyup].some(Boolean)) return;
  if (getComputedStyle(child).pointerEvents === "none") return;
  const allowed = () => {
    const named = shell.matches("[aria-label], [aria-labelledby]");
    if (shell.role === "presentation") {
      return !named && !shell.onkeydown && child.matches('[role="listbox"], [role="menu"]');
    }
    const grids = child.querySelectorAll('[role="grid"]');
    if (shell.role !== "menu" || grids.length !== 1 || !grids[0].querySelector('[role="button"]')) return false;
    return !named || submenu && grids[0].matches('[aria-label], [aria-labelledby]');
  };
  if (!allowed()) return;
  const style = getComputedStyle(shell);
  const box = shell.getBoundingClientRect();
  const inner = child.getBoundingClientRect();
  const fits = (side: string, gap: number) => {
    const padding = Number.parseFloat(style.getPropertyValue(`padding-${side}`));
    const border = Number.parseFloat(style.getPropertyValue(`border-${side}-width`));
    return padding >= 0 && padding <= 8 && border >= 0 && border <= 1 && gap === padding + border;
  };
  const fillsShell = () => fits("top", inner.top - box.top) && fits("left", inner.left - box.left)
    && fits("bottom", box.bottom - inner.bottom) && fits("right", box.right - inner.right);
  if (fillsShell()) shell.setAttribute("data-state-rule-shell", "");
}

export type Popup = NonNullable<ReturnType<typeof markPopup>>;

interface GridPosition {
  index: string | null;
  grid: boolean;
}

interface Stop extends GridPosition {
  appearances: { index: string; look: string[] }[];
  resting: string[] | undefined;
  lost: boolean;
  field: boolean;
}

type PopupTools = { look: (element: Element) => string[] };

export function popupStop(): Promise<GridPosition>;
export function popupStop(tools: PopupTools, sample: boolean): Promise<Stop>;
export async function popupStop(tools?: PopupTools, sample?: boolean) {
  const scope = document.querySelector("[data-state-rule-popup]");
  const active = document.activeElement;
  const focused = () => {
    const id = active?.getAttribute("aria-activedescendant");
    if (!active || !id) return active;
    if (!active.matches('[role="combobox"], [role="listbox"], [role="grid"], [role="tree"], [role="menu"], [role="treegrid"]')) return null;
    const target = document.getElementById(id);
    if (!target || !scope?.contains(target)) return null;
    const controlled = document.getElementById(active.getAttribute("aria-controls") ?? "");
    if (target.closest('[role="listbox"]') && target.role !== "option") return null;
    return active.contains(target) || controlled?.contains(target) ? target : null;
  };
  const target = focused();
  const index = target?.getAttribute("data-state-rule-control") ?? null;
  if (!tools) return { index, grid: Boolean(target?.closest('[role="grid"]')) };
  const { look } = tools;
  const inside = () => scope?.contains(active) || active?.matches('[data-state-rule-trigger][role="combobox"]');
  const visible = (element: Element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !element.closest("[data-closed], [inert], [aria-hidden=true]");
  const controls = [...document.querySelectorAll("[data-state-rule-control]")].filter(visible);
  const sampleRest = async () => {
    if (index === null || !(target instanceof HTMLElement) || target !== active || !scope?.contains(target) || !visible(target)) return;
    target.blur();
    await Promise.resolve();
    if (target === document.activeElement || !visible(target)) return;
    const resting = look(target);
    target.focus({ preventScroll: true });
    await Promise.resolve();
    return resting;
  };
  const resting = sample ? await sampleRest() : undefined;
  const appearances = controls.map(element => ({ index: element.getAttribute("data-state-rule-control")!, look: look(element) }));
  return {
    index, appearances, resting,
    lost: active !== document.activeElement || !inside() || !target || !visible(target),
    field: target === active && active?.matches("input, textarea") === true,
    grid: Boolean(target?.closest('[role="grid"]')),
  };
}

const gridPosition: () => Promise<GridPosition> = popupStop;
type Read = (sample?: boolean) => Promise<Stop>;

interface Walk {
  page: Page;
  read: Read;
  rings: Map<string, boolean>;
  count: number;
}

interface KeyboardWalk extends Walk {
  initial: string | null;
  resting: Map<string, string[]>;
}

function record(walk: KeyboardWalk, stop: Stop) {
  if (stop.lost) return;
  if (walk.initial !== stop.index) walk.initial = null;
  const current = stop.appearances.find(item => item.index === stop.index);
  const others = stop.appearances.filter(item => item !== current);
  for (const item of others) walk.resting.set(item.index, item.look);
  if (!current || current.index === walk.initial) return;
  const resting = stop.resting ?? walk.resting.get(current.index);
  const ring = resting && current.look.some((value, i) => value !== resting[i] && others.every(item => item.look[i] !== value));
  walk.rings.set(current.index, ring || walk.rings.get(current.index) || false);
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
      const stop = await walk.page.evaluate(gridPosition);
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

async function closePopup(page: Page, key: string, landing = "[data-state-rule-trigger]") {
  await page.keyboard.press(key);
  return page.waitForFunction(target => {
    const panel = document.querySelector("[data-state-rule-popup]");
    return !panel?.checkVisibility() && document.activeElement?.matches(target);
  }, landing, { timeout: 1_000 }).then(() => true, () => false);
}

export async function leavePopup(page: Page, found: string[], landing?: string) {
  const returned = await closePopup(page, "Escape", landing);
  if (returned) return { returned, closed: true };
  found.push("Escape did not return focus to the popup trigger");
  return { returned, closed: await page.evaluate(() => !document.querySelector("[data-state-rule-popup]")?.checkVisibility()) };
}

async function checkSubmenu(walk: KeyboardWalk, popup: Popup, found: string[]) {
  const { page } = walk;
  await page.keyboard.press("ArrowRight");
  const entered = await page.waitForFunction(({ id, single }) => {
    const trigger = document.querySelector("[data-state-rule-trigger]");
    const panel = document.getElementById(trigger?.getAttribute("aria-controls") ?? id);
    if (!panel?.contains(document.activeElement)) return false;
    panel.setAttribute("data-state-rule-popup", "");
    if (single && document.activeElement?.matches('[role^="menuitem"], [role="option"]')) {
      document.activeElement.setAttribute("data-state-rule-control", "0");
    }
    return true;
  }, { id: popup.id, single: walk.count === 1 }, { timeout: 1_000 }).then(() => true, () => false);
  if (!entered) {
    found.push("ArrowRight did not enter the submenu");
    return false;
  }
  if (walk.count === 1) record(walk, await walk.read(true));
  const key = popup.grid ? "Escape" : "ArrowLeft";
  if (await closePopup(page, key)) return true;
  found.push(`${key} did not leave the submenu`);
  return false;
}

function recordOpeningStyles(walk: KeyboardWalk, start: Stop) {
  if (start.index !== null && start.resting) walk.resting.set(start.index, start.resting);
  for (const item of start.appearances) {
    if (item.index !== start.index) walk.resting.set(item.index, item.look);
  }
}

export async function walkPopup(input: Walk, popup: Popup, found: string[]) {
  const start = await input.read(true);
  const initial = !popup.grid && !start.field && input.count > 1 ? start.index : null;
  const walk: KeyboardWalk = { ...input, initial, resting: new Map() };
  if (!start.lost) {
    recordOpeningStyles(walk, start);
    if (popup.grid) await walkGrid(walk);
    else await walkList(walk, start);
  }
  if (start.lost || (await walk.read()).lost) found.push("the popup lost focus");
  if (walk.count === 1 && !popup.nested) record(walk, await walk.read(true));
  const { returned, closed } = await leavePopup(walk.page, found);
  if (!returned) return closed;
  return !popup.nested || checkSubmenu(walk, popup, found);
}
