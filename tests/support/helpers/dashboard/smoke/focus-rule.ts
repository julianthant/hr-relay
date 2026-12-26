import { markPopup, popupStop, walkPopup } from "./popup-focus.js";
import type { StateRuleContext } from "./state-rules.js";
import { expect, type Page } from "@playwright/test";

const CONTROL_SELECTOR = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="checkbox"], '
  + '[role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="combobox"], [tabindex]';

interface FocusProbeControl {
  readonly index: string;
  readonly label: string;
  readonly composite: boolean;
  readonly radios: string | null;
}
interface FocusStop {
  readonly index: string | null;
  readonly nowhere: boolean;
  readonly guard: boolean;
  readonly ring: boolean;
  readonly element: string;
  readonly tabStops: number;
}
const FOCUS_GUARD_LIMIT_MS = 1_000;

function focusTools() {
  const stoodInFor = (element: Element): readonly Element[] => {
    const box = element.getBoundingClientRect();
    const overlay = element instanceof HTMLInputElement && getComputedStyle(element).opacity === "0";
    const typed = element.matches("input:not([type=checkbox], [type=radio], [type=range]), textarea");
    const field = typed ? element.closest('[data-slot="search-field-group"], [data-slot="input-group"], .ds-secret-input') : null;
    if (field !== null) return [element, field];
    if (!(element instanceof HTMLInputElement) || box.width > 1 && box.height > 1 && !overlay) return [element];
    return [...element.labels ?? []].flatMap(label => [label, ...label.querySelectorAll("*")]).filter(part => part !== element);
  };
  const look = (element: Element): string => JSON.stringify(stoodInFor(element).map(part => {
    const style = getComputedStyle(part);
    const outline = style.outlineStyle === "none" || Number.parseFloat(style.outlineWidth) === 0 ? "none" : `${style.outlineWidth} ${style.outlineColor}`;
    return [outline, style.boxShadow, style.borderColor, style.backgroundColor];
  }));
  const pending = new Map<HTMLElement, string>();
  const beforeEntry = new WeakMap<Element, string>();
  const observeEntry = (event: FocusEvent) => {
    const item = event.relatedTarget;
    if (!(item instanceof Element) || !item.hasAttribute("data-state-rule-control")) return;
    if (item.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !item.closest("[data-closed], [inert], [aria-hidden=true]")) beforeEntry.set(item, look(item));
  };
  const delegatesFocus = (element: HTMLElement) => {
    if (element.matches("[data-state-rule-popup][data-state-rule-shell]")) return true;
    if (element.matches('[data-state-rule-popup][role="menu"]:has([role="grid"])')) return false;
    if (element.getAttribute("role") === "tablist" && element.querySelector('[role="tab"][aria-selected="true"]:not(:disabled, [aria-disabled="true"])') !== null) return true;
    if (element.getAttribute("role") === "menu" && element.querySelector('[role^="menuitem"]:not(:disabled, [aria-disabled="true"])') !== null) return true;
    if (element.getAttribute("tabindex") === "-1") {
      const settingsPath = element.getAttribute("data-settings-path");
      if (settingsPath !== null && element.matches('div[role="group"]')
        && element.closest("[data-settings-target]")?.getAttribute("data-settings-target") === settingsPath) return true;
      if (!element.matches('a[href], button, input, select, textarea, [role]:not([role="dialog"], [role="alertdialog"])')) return true;
    }
    return false;
  };
  const candidates = (selector: string) => {
    const popup = document.querySelector("[data-state-rule-popup]");
    if (!popup && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const all = popup ? `${selector}, [role^="menuitem"], [role="option"]` : selector;
    return [...document.querySelectorAll<HTMLElement>(`body :is(${all})`)];
  };
  return { stoodInFor, look, delegatesFocus, candidates, pending, beforeEntry, observeEntry };
}

function tagControls({ stoodInFor, look, delegatesFocus, candidates, pending }: ReturnType<typeof focusTools>, selector: string) {
  const controls: FocusProbeControl[] = [];
  const still = document.createElement("style");
  still.setAttribute("data-state-rule-still", "");
  still.textContent = "* { transition: none !important; }";
  document.head.append(still);
  const composite = '[role="radiogroup"], [role="tablist"], [role="menu"], [role="menubar"], [role="listbox"], [role="toolbar"], [role="grid"], [role="tree"]';
  const popup = document.querySelector("[data-state-rule-popup]");
  const describe = (element: HTMLElement, shown: readonly Element[]) => {
    const stoodIn = shown[0] instanceof HTMLElement && shown[0] !== element ? shown[0].innerText : element.innerText;
    const text = (element.getAttribute("aria-label") ?? stoodIn).trim().slice(0, 40);
    return text === "" ? `<${element.tagName.toLowerCase()} class="${element.className.slice(0, 60)}">` : `"${text}"`;
  };
  for (const element of candidates(selector)) {
    const visibleParts = () => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || getComputedStyle(element).visibility === "hidden") return [];
      const shown = stoodInFor(element).filter(part => { const partBox = part.getBoundingClientRect(); return partBox.width > 1 && partBox.height > 1; });
      if (shown.length === 0) return [];
      if (element.matches(':disabled, [aria-disabled="true"]') || element.closest('[inert], [aria-hidden="true"]') !== null) return [];
      return shown;
    };
    const shown = visibleParts();
    if (shown.length === 0) continue;
    if (popup?.contains(element)) pending.delete(element);
    if (delegatesFocus(element)) continue;
    const index = String(controls.length);
    const label = describe(element, shown);
    if (popup && !popup.contains(element)) {
      pending.set(element, label);
      continue;
    }
    element.setAttribute("data-state-rule-control", index);
    element.setAttribute("data-state-rule-look", look(element));
    const radio = element instanceof HTMLInputElement && element.type === "radio";
    controls.push({ index, label,
      composite: !radio && element.closest(composite) !== null, radios: radio ? `${element.form?.id ?? ""}/${element.name}` : null });
  }
  return controls;
}

function readFocus({ look }: ReturnType<typeof focusTools>, indexToFocus?: string): FocusStop {
  if (indexToFocus !== undefined) document.querySelector<HTMLElement>(`[data-state-rule-control="${indexToFocus}"]`)?.focus();
  const active = document.activeElement;
  if (active === null) return { index: null, nowhere: true, guard: false, ring: false, element: "(none)", tabStops: 1 };
  const segmented: Readonly<Record<string, number>> = { date: 4, month: 3, week: 3, time: 6, "datetime-local": 9 };
  const index = active.getAttribute("data-state-rule-control");
  const attributes = ["id", "role", "tabindex", "aria-label"].flatMap(name => {
    const value = active.getAttribute(name);
    return value === null ? [] : [` ${name}=${JSON.stringify(value)}`];
  });
  return { index, nowhere: active === document.body, guard: active.hasAttribute("data-radix-focus-guard"),
    ring: index !== null && look(active) !== active.getAttribute("data-state-rule-look"),
    element: `<${active.localName}${attributes.join("")}>`,
    tabStops: active instanceof HTMLInputElement ? segmented[active.type] ?? 1 : 1 };
}

type ReadFocus = (index?: string) => Promise<FocusStop>;

async function walkWidget(page: Page, read: ReadFocus, members: number, rings: Map<string, boolean>) {
  for (const key of ["ArrowRight", "ArrowDown"]) {
    for (let moves = 0; moves < members; moves += 1) {
      const before = (await read()).index;
      await page.keyboard.press(key);
      let moved = await read();
      for (let waited = 0; waited < 10 && moved.index === before; waited += 1) {
        await page.waitForTimeout(20);
        moved = await read();
      }
      if (moved.index === null || rings.has(moved.index)) break;
      rings.set(moved.index, moved.ring);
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

async function walkTabs({ page, recordTabStop }: StateRuleContext, controls: readonly FocusProbeControl[], read: ReadFocus) {
  const rings = new Map<string, boolean>();
  const tabStops = new Set<string>();
  const byIndex = new Map(controls.map(control => [control.index, control]));
  const members = controls.filter(control => control.composite).length;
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

function missedControls({ pending }: ReturnType<typeof focusTools>) {
  const missed: string[] = [];
  for (const [element, label] of pending) {
    if (element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && element.offsetWidth && element.offsetHeight
      && !element.closest('[inert], [aria-hidden="true"], [data-closed]')) continue;
    missed.push(`${label} disappeared and was not checked in a popup`);
    pending.delete(element);
  }
  return missed;
}

function clearControls({ observeEntry }: ReturnType<typeof focusTools>) {
  document.removeEventListener("blur", observeEntry, true);
  document.querySelector("[data-state-rule-still]")?.remove();
  for (const name of ["data-state-rule-shell", "data-state-rule-popup", "data-state-rule-trigger"]) {
    for (const element of document.querySelectorAll(`[${name}]`)) element.removeAttribute(name);
  }
  for (const element of document.querySelectorAll("[data-state-rule-control]")) {
    element.removeAttribute("data-state-rule-control");
    element.removeAttribute("data-state-rule-look");
  }
}

async function checkNames(page: Page, controls: readonly FocusProbeControl[], found: string[]) {
  for (const { index, label } of controls) {
    const named = await expect(page.locator(`[data-state-rule-control="${index}"]`)).toHaveAccessibleName(/\S/u, { timeout: 250 })
      .then(() => true, () => false);
    if (!named) found.push(`${label} has no name`);
  }
}

function checkRings(controls: readonly FocusProbeControl[], rings: Map<string, boolean>, found: string[]) {
  for (const { index, label } of controls) {
    const ring = rings.get(index);
    if (ring === undefined) found.push(`${label} cannot be reached with the keyboard`);
    else if (!ring) found.push(`${label} shows no focus ring`);
  }
}

export async function namedAndFocusable(context: StateRuleContext): Promise<readonly string[]> {
  const { page } = context;
  const found: string[] = [];
  const tools = await page.evaluateHandle(focusTools);
  try {
    let popup = await page.evaluate(markPopup);
    while (popup !== null) {
      const controls = await tools.evaluate(tagControls, CONTROL_SELECTOR);
      await checkNames(page, controls, found);
      const rings = new Map<string, boolean>();
      if (controls.length === 1) await tools.evaluate(({ observeEntry }) => document.addEventListener("blur", observeEntry, true));
      const read = () => tools.evaluate(popupStop);
      const closed = await walkPopup({ page, read, rings, count: controls.length }, popup, found);
      checkRings(controls, rings, found);
      found.push(...await tools.evaluate(missedControls));
      await tools.evaluate(clearControls);
      if (!closed) return found;
      popup = await page.evaluate(markPopup);
    }
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    found.push(...await tools.evaluate(missedControls));
    const controls = await tools.evaluate(tagControls, CONTROL_SELECTOR);
    await checkNames(page, controls, found);
    const read: ReadFocus = index => tools.evaluate(readFocus, index);
    const rings = await walkTabs(context, controls, read);
    const reachedGroups = new Set(controls.filter(control => control.radios !== null && rings.has(control.index)).map(control => control.radios));
    for (const { index, radios } of controls) {
      if (radios === null || rings.has(index) || !reachedGroups.has(radios)) continue;
      const stop = await read(index);
      if (stop.index === index) rings.set(index, stop.ring);
    }
    checkRings(controls, rings, found);
  } finally {
    try { await tools.evaluate(clearControls); }
    finally { await tools.dispose(); }
  }
  return found;
}
