import { expect, type Page } from "@playwright/test";

export function checkInlineList({ look }: { look: (element: Element) => string[] }) {
  const list = document.querySelector("[data-state-rule-inline]");
  if (!list) return null;
  const field = document.querySelector("[data-state-rule-field]");
  const active = document.getElementById(field?.getAttribute("aria-activedescendant") ?? "");
  const options = [...list.querySelectorAll('[role="option"]:not([aria-disabled="true"], :disabled)')]
    .filter(item => item.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !item.closest('[aria-hidden="true"], [inert]'));
  const singleRest = () => {
    if (!active || options.length !== 1 || options[0] !== active) return undefined;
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
    singleRest: singleRest(),
    invalidTarget: field?.hasAttribute("aria-activedescendant") && (!active || !options.includes(active)),
    focused: document.activeElement === field,
    active: active === null ? -1 : options.indexOf(active),
    options: options.map(item => ({ id: item.id, look: look(item), label: item.textContent.trim().slice(0, 40) })),
  };
}

type Snapshot = NonNullable<ReturnType<typeof checkInlineList>>;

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

export async function inlineFindings(page: Page, read: () => Promise<Snapshot | null>, start: Snapshot) {
  const found: string[] = [];
  if (!start.focused) found.push("The dialog did not keep focus in the search field");
  if (start.invalidTarget) found.push("The active descendant is not an available option");
  await checkListNames(page, found);
  const rest = start.options.map((item, index) => index === start.active ? start.singleRest : item.look);
  const visible = new Set<number>();
  for (const { key, index } of listSteps(start.options.length)) {
    await page.keyboard.press(key);
    const state = await read();
    if (!state?.focused || state.active !== index || state.options[index]?.id !== start.options[index].id) {
      found.push(`${key} did not activate "${start.options[index].label}" from the search field`);
      continue;
    }
    for (const [i, item] of state.options.entries()) {
      if (i !== index) rest[i] = item.look;
    }
    if (highlighted(state, index, rest[index])) visible.add(index);
  }
  for (const [index, option] of start.options.entries()) {
    if (!visible.has(index)) found.push(`"${option.label}" shows no active state`);
  }
  return found;
}

export async function closeInlineDialog(page: Page, found: string[]) {
  const field = page.locator("[data-state-rule-field]");
  const dialog = page.locator('[role="dialog"]').filter({ has: field });
  await dialog.evaluate(element => element.setAttribute("data-state-rule-dialog", ""));
  const opener = page.locator('[aria-haspopup="dialog"][aria-expanded="true"]');
  if (await opener.count() === 1) await opener.evaluate(button => button.setAttribute("data-state-rule-opener", ""));
  if (await field.inputValue()) {
    await page.keyboard.press("Escape");
    if (!await field.isVisible() || await field.inputValue()) {
      found.push("Escape did not clear the search field");
      return;
    }
  }
  await page.keyboard.press("Escape");
  const closed = await expect(page.locator("[data-state-rule-dialog]")).toBeHidden({ timeout: 1_000 }).then(() => true, () => false);
  if (!closed) found.push("Escape did not close the dialog");
  const returned = await expect(page.locator("[data-state-rule-opener]")).toBeFocused({ timeout: 1_000 }).then(() => true, () => false);
  if (!returned) found.push("Escape did not return focus to the dialog opener");
}
