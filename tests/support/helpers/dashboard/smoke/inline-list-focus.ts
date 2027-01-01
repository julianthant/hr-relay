import { expect, type Page } from "@playwright/test";

export function checkInlineList({ look }: { look: (element: Element) => string[] }) {
  const dialogs = document.querySelectorAll('[role="dialog"].search-palette');
  if (!dialogs.length) return null;
  const fields = dialogs[0].querySelectorAll('[role="combobox"]');
  const lists = dialogs[0].querySelectorAll('[role="listbox"]');
  const field = fields[0];
  const list = lists[0];
  const paired = () => dialogs.length === 1 && fields.length === 1 && lists.length === 1
    && field.matches('.search-palette-field input[cmdk-input][aria-expanded="true"]')
    && list.matches(".search-palette-list[cmdk-list]") && document.getElementById(field.getAttribute("aria-controls") ?? "") === list
    && list.checkVisibility() && !list.closest('[data-closed], [aria-hidden="true"], [inert]');
  if (!paired()) return "Search requires one field and one results list" as const;
  const entering = !list.hasAttribute("data-state-rule-inline");
  list.setAttribute("data-state-rule-inline", "");
  field.setAttribute("data-state-rule-field", "");
  const active = document.getElementById(field.getAttribute("aria-activedescendant") ?? "");
  const options = [...list.querySelectorAll('[role="option"]:not([aria-disabled="true"], :disabled)')]
    .filter(item => item.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !item.closest('[aria-hidden="true"], [inert]'));
  const selected = list.querySelectorAll('[role="option"]:is([aria-selected="true"], [data-selected="true"])');
  const valid = () => selected.length === 0 ? !field.hasAttribute("aria-activedescendant")
    : active !== null && options.includes(active) && selected.length === 1 && selected[0] === active
      && active.matches('[aria-selected="true"][data-selected="true"]');
  const inView = () => {
    if (!active) return false;
    const row = active.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    const top = box.top + list.clientTop;
    const left = box.left + list.clientLeft;
    return row.height > 0 && row.width > 0 && row.top >= top && row.bottom <= top + list.clientHeight
      && row.left >= left && row.right <= left + list.clientWidth;
  };
  const resting = () => {
    if (!active || !options.includes(active)) return undefined;
    const sample = active.cloneNode(true);
    if (!(sample instanceof Element)) return undefined;
    sample.removeAttribute("id");
    sample.setAttribute("aria-selected", "false");
    sample.setAttribute("data-selected", "false");
    active.after(sample);
    try { return look(sample); }
    finally { sample.remove(); }
  };
  return {
    inView: inView(), invalidTarget: !valid(), listId: list.id,
    rest: entering ? resting() : undefined,
    focused: document.activeElement === field,
    active: active === null ? -1 : options.indexOf(active),
    options: options.map(item => ({ id: item.id, look: look(item), label: item.textContent.trim().slice(0, 40) })),
  };
}

type Reading = ReturnType<typeof checkInlineList>;
type Snapshot = Exclude<Reading, string | null>;

function highlighted(state: Snapshot, index: number, rest: string[] | undefined) {
  const current = state.options[index];
  if (!current || !rest) return false;
  return current.look.some((value, i) => value !== rest[i] && state.options.every((other, j) => j === index || other.look[i] !== value));
}

async function checkListNames(page: Page, found: string[]) {
  const list = page.locator("[data-state-rule-inline]");
  const options = await list.getByRole("option", { disabled: false }).all();
  for (const element of [list, ...options]) {
    const named = await expect(element).toHaveAccessibleName(/\S/u, { timeout: 250 }).then(() => true, () => false);
    if (!named) found.push("The list or one of its options has no name");
  }
}

function listSteps(count: number) {
  const indices = Array.from({ length: count }, (_, index) => index);
  if (!count) return [];
  return [
    { key: "End", index: count - 1 },
    { key: "Home", index: 0 },
    ...indices.slice(1).map(index => ({ key: "ArrowDown", index })),
    { key: "Home", index: 0 },
    { key: "End", index: count - 1 },
    ...indices.slice(0, -1).reverse().map(index => ({ key: "ArrowUp", index })),
  ];
}

export async function inlineFindings(page: Page, read: () => Promise<Reading>, start: Snapshot) {
  const found: string[] = [];
  if (!start.focused) found.push("The dialog did not keep focus in the search field");
  if (start.invalidTarget) found.push("The active descendant is not an available option");
  await checkListNames(page, found);
  const rest = start.options.map((item, index) => index === start.active ? start.rest : item.look);
  const check = (state: Snapshot, key: string, index: number) => {
    const label = start.options[index].label;
    if (!state.inView) found.push(`${key}: "${label}" is outside the visible list`);
    if (!highlighted(state, index, rest[index])) found.push(`${key}: "${label}" shows no active state`);
  };
  if (start.active >= 0) check(start, "Entry", start.active);
  for (const { key, index } of listSteps(start.options.length)) {
    await page.keyboard.press(key);
    const state = await read();
    if (typeof state === "string") return found.concat(state);
    if (!state?.focused || state.invalidTarget || state.listId !== start.listId || state.active !== index || state.options[index]?.id !== start.options[index].id) {
      found.push(`${key} did not activate "${start.options[index].label}" from the search field`);
      continue;
    }
    check(state, key, index);
    for (const [i, item] of state.options.entries()) {
      if (i !== index) rest[i] = item.look;
    }
  }
  return found;
}

export async function closeInlineDialog(page: Page, found: string[]) {
  const field = page.locator("[data-state-rule-field]");
  const dialog = page.locator('[role="dialog"]').filter({ has: field });
  await dialog.evaluate(element => element.setAttribute("data-state-rule-dialog", ""));
  const opener = page.locator('[aria-haspopup="dialog"][aria-expanded="true"]');
  if (await opener.count() === 1) await opener.evaluate(button => button.setAttribute("data-state-rule-opener", ""));
  await field.focus();
  if (await field.inputValue()) {
    await page.keyboard.press("Escape");
    if (!await field.isVisible() || await field.inputValue() || !await field.evaluate(input => input === document.activeElement)) {
      found.push("Escape did not clear the search field");
      return;
    }
  }
  await page.keyboard.press("Escape");
  const returned = await page.waitForFunction(() => !document.querySelector("[data-state-rule-dialog]")?.checkVisibility()
    && document.activeElement?.hasAttribute("data-state-rule-opener"), undefined, { timeout: 1_000 }).then(() => true, () => false);
  if (returned) return;
  const open = await page.locator("[data-state-rule-dialog]").isVisible();
  if (open) found.push("Escape did not close the dialog");
  if (!open || !await page.locator("[data-state-rule-opener]:focus").count()) found.push("Escape did not return focus to the dialog opener");
}
