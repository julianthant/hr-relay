import { checkInlineList, closeInlineDialog, inlineFindings } from "./inline-list-focus.js";
import { markPopup, markShell, popupStop, walkPopup } from "./popup-focus.js";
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
  const look = (element: Element) => stoodInFor(element).flatMap(part => {
    const style = getComputedStyle(part);
    const outline = style.outlineStyle === "none" || Number.parseFloat(style.outlineWidth) === 0 ? "none" : `${style.outlineWidth} ${style.outlineColor}`;
    return [outline, style.boxShadow, style.borderColor, style.backgroundColor];
  });
  const pending = new Map<HTMLElement, { label: string; place: string }>();
  const placeOf = (element: HTMLElement) => {
    const path = [];
    let node = element;
    while (node.parentElement) {
      path.push([...node.parentElement.children].indexOf(node));
      node = node.parentElement;
    }
    const labelledBy = element.getAttribute("aria-labelledby")?.split(/\s+/u).map(id => document.getElementById(id)?.textContent).join(" ");
    const name = (labelledBy ?? element.ariaLabel ?? element.innerText).trim().replace(/\s+/gu, " ");
    return JSON.stringify([path, element.localName, element.role, name]);
  };
  const admit = (element: HTMLElement) => {
    if (pending.delete(element) || pending.size === 0) return;
    const place = placeOf(element);
    for (const [old, saved] of pending) {
      if (old.isConnected || !(old.id && old.id === element.id || saved.place === place)) continue;
      pending.delete(old);
      break;
    }
  };
  const delegatesFocus = (element: HTMLElement) => {
    if (element.matches('[data-state-rule-shell], [data-state-rule-inline][tabindex="-1"], [data-state-rule-inline] [role="option"][tabindex="-1"]')) return true;
    if (element.matches('[data-state-rule-popup][role="menu"]:has([role="grid"])')) return false;
    if (element.getAttribute("role") === "tablist" && element.querySelector('[role="tab"][aria-selected="true"]:not(:disabled, [aria-disabled="true"])') !== null) return true;
    if (element.role === "menu" && element.tabIndex < 0 && element.querySelector('[role^="menuitem"]:not(:disabled, [aria-disabled="true"])') !== null) return true;
    if (element.getAttribute("tabindex") !== "-1") return false;
    const settingsPath = element.getAttribute("data-settings-path");
    if (settingsPath !== null && element.matches('div[role="group"]')
      && element.closest("[data-settings-target]")?.getAttribute("data-settings-target") === settingsPath) return true;
    return !element.matches('a[href], button, input, select, textarea, [role]:not([role="dialog"], [role="alertdialog"])');
  };
  return { stoodInFor, look, delegatesFocus, pending, placeOf, admit };
}

function tagControls({ stoodInFor, look, delegatesFocus, pending, placeOf, admit }: ReturnType<typeof focusTools>, selector: string) {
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
  const all = popup || pending.size ? `${selector}, [role^="menuitem"], [role="option"]` : selector;
  for (const element of document.querySelectorAll<HTMLElement>(`body :is(${all})`)) {
    const visibleParts = () => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || getComputedStyle(element).visibility === "hidden") return [];
      const shown = stoodInFor(element).filter(part => {
        const partBox = part.getBoundingClientRect();
        return partBox.width > 1 && partBox.height > 1;
      });
      if (element.matches(':disabled, [aria-disabled="true"]') || element.closest('[inert], [aria-hidden="true"]') !== null) return [];
      return shown;
    };
    const shown = visibleParts();
    if (shown.length === 0 || delegatesFocus(element)) continue;
    const index = String(controls.length);
    const label = describe(element, shown);
    if (popup && !popup.contains(element)) {
      pending.set(element, { label, place: placeOf(element) });
      continue;
    }
    admit(element);
    element.setAttribute("data-state-rule-control", index);
    element.setAttribute("data-state-rule-look", JSON.stringify(look(element)));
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
    ring: index !== null && JSON.stringify(look(active)) !== active.getAttribute("data-state-rule-look"),
    element: `<${active.localName}${attributes.join("")}>`,
    tabStops: active instanceof HTMLInputElement ? segmented[active.type] ?? 1 : 1 };
}

type ReadFocus = (index?: string) => Promise<FocusStop>;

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

async function walkTabs({ page, recordTabStop }: StateRuleContext, controls: readonly FocusProbeControl[], read: ReadFocus) {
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

function missedControls({ pending }: ReturnType<typeof focusTools>) {
  return [...pending.values()].map(({ label }) => `${label} was not checked in a popup or on the page`);
}

function clearControls() {
  document.querySelector("[data-state-rule-still]")?.remove();
  for (const name of ["data-state-rule-shell", "data-state-rule-popup", "data-state-rule-trigger",
    "data-state-rule-inline", "data-state-rule-field", "data-state-rule-opener", "data-state-rule-dialog"]) {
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
    let inline = await tools.evaluate(checkInlineList);
    for (;;) {
      if (typeof inline === "string") return found.concat(inline);
      const popup = await page.evaluate(markPopup);
      if (popup === null) break;
      await page.evaluate(markShell);
      const controls = await tools.evaluate(tagControls, CONTROL_SELECTOR);
      await checkNames(page, controls, found);
      const rings = new Map<string, boolean>();
      const read = (sample = false) => tools.evaluate(popupStop, sample);
      const closed = await walkPopup({ page, read, rings, count: controls.length }, popup, found);
      checkRings(controls, rings, found);
      await tools.evaluate(clearControls);
      if (!closed) return found.concat(await tools.evaluate(missedControls));
      inline = await tools.evaluate(checkInlineList);
    }
    if (inline) found.push(...await inlineFindings(page, () => tools.evaluate(checkInlineList), inline));
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    const controls = await tools.evaluate(tagControls, CONTROL_SELECTOR);
    found.push(...await tools.evaluate(missedControls));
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
    if (inline) await closeInlineDialog(page, found);
  } finally {
    try { await tools.evaluate(clearControls); }
    finally { await tools.dispose(); }
  }
  return found;
}
