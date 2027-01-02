import assert from "node:assert/strict";
import { act, type ComponentProps } from "react";
import { RunStartDialog } from "../../../../src/dashboard/surfaces/run-start/run-start.js";

export async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

export interface OpenDialog {

  readonly typedInput: () => HTMLTextAreaElement;

  readonly fill: (label: string, next: string) => Promise<void>;

  readonly disabled: (name: string) => boolean;

  readonly stage: () => string;
  readonly text: () => string;
  readonly press: (name: string) => Promise<void>;

  readonly rerender: (extra: Partial<ComponentProps<typeof RunStartDialog>>) => Promise<void>;
  readonly type: (next: string) => Promise<void>;
  readonly enter: (options?: { shift?: boolean; on?: Element }) => Promise<boolean>;
  readonly choosePriority: (next: string) => Promise<void>;
  readonly chooseBrowserMode: (next: string) => Promise<void>;
  readonly drop: (file: File) => Promise<void>;
}

export function buttons(): HTMLButtonElement[] {
  return [...document.body.querySelectorAll("button")];
}

export function buttonName(button: HTMLButtonElement): string {
  const explicit = button.getAttribute("aria-label");
  if (explicit !== null) return explicit;
  const labelledBy = button.getAttribute("aria-labelledby");
  if (labelledBy !== null) {
    return labelledBy.split(/\s+/u)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
  }
  return (button.textContent ?? "").trim();
}

function typeInto(node: HTMLTextAreaElement | HTMLSelectElement | HTMLInputElement, next: string): void {
  const prototype = node instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : node instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype;
  const descriptor: { set?: (this: unknown, value: string) => void } | undefined =
    Object.getOwnPropertyDescriptor(prototype, "value");
  const setter = descriptor?.set;
  if (setter === undefined) {
    throw new Error(`this environment has no native value setter for <${node.tagName.toLowerCase()}>`);
  }
  setter.call(node, next);
  node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

const typedInput = (): HTMLTextAreaElement => {
  const box = document.body.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
  if (box === null) throw new Error("the Run Modal drew no typed-input box");
  return box;
};

const stage = (): string => {
  const current = document.body.querySelector('[aria-current="step"]');
  if (current === null) throw new Error("the stage rail names no current stage");
  return (current.textContent ?? "").replace(/^\d+/u, "").trim();
};

const switchNamed = (name: string): HTMLInputElement | undefined => [...document.body.querySelectorAll<HTMLInputElement>('[role="switch"], [role="checkbox"]')]
  .find(node => [name, `Include ${name}`, `${name} (required)`].includes(node.closest("label")?.querySelector(".ds-switch-copy > span")?.textContent ?? "") || node.getAttribute("aria-label") === name);

const press = async (name: string): Promise<void> => {
  if (/^(Start|Create rerun)/u.test(name) && !buttons().some(button => buttonName(button) === name)) {
    for (let guard = 0; guard < 6 && stage() !== "Start"; guard += 1) {
      const before = stage();
      const next = buttons().find(button => buttonName(button) === "Next");
      if (next === undefined) break;
      await act(async () => { next.click(); });
      await settle();
      if (stage() === before) break;
    }
    for (let wait = 0; wait < 6; wait += 1) await settle();
  }
  const visibleMatches = buttons().filter((button) => (button.textContent ?? "").trim() === name);
  const matches = visibleMatches.length > 0
    ? visibleMatches
    : buttons().filter((button) => buttonName(button) === name);
  const only = matches[0] ?? switchNamed(name);
  if (matches.length > 1 || only === undefined) {
    throw new Error(
      `expected exactly one control named "${name}", found ${String(matches.length)} among `
      + `[${buttons().map((button) => JSON.stringify(buttonName(button))).join(", ")}]`,
    );
  }
  await act(async () => {
    only.focus();
    only.click();
  });
  await settle();
};

const type = async (next: string): Promise<void> => {
  const box = typedInput();
  await act(async () => {
    typeInto(box, next);
  });
};

const enter = async (options: { shift?: boolean; on?: Element } = {}): Promise<boolean> => {
  const event = new KeyboardEvent("keydown", { key: "Enter", shiftKey: options.shift === true, bubbles: true, cancelable: true });
  await act(async () => { (options.on ?? typedInput()).dispatchEvent(event); });
  await settle();
  return event.defaultPrevented;
};

const chooseSwitch = async (name: string, on: boolean) => {
  const node = switchNamed(name);
  assert.ok(node, `missing switch ${name}`);
  if (node.checked !== on) await act(async () => node.click());
};
const chooseRadio = async (name: string, value: string) => {
  const radio = document.querySelector<HTMLInputElement>(`input[type="radio"][name^="${name}-"][value="${value}"]`);
  assert.ok(radio, `missing ${name}: ${value}`);
  await act(async () => radio.click());
};
const choosePriority = (value: string) => chooseSwitch("Priority", value === "interactive");
const chooseBrowserMode = (value: string) => chooseRadio("Browser mode", value);

const drop = async (file: File): Promise<void> => {
  const input = document.body.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error("the spreadsheet arm drew no file input");
  }
  Object.defineProperty(input, "files", {
    configurable: true,
    value: { 0: file, length: 1, item: (index: number) => (index === 0 ? file : null) },
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  await settle();
};

const fill = async (label: string, next: string): Promise<void> => {
  const found = [...document.body.querySelectorAll("label")]
    .filter((candidate) => (candidate.textContent ?? "").trim() === label);
  const only = found[0];
  if (found.length !== 1 || only === undefined) {
    throw new Error(`expected exactly one control labelled "${label}", found ${String(found.length)}`);
  }
  const control = document.getElementById(only.htmlFor);
  if (control instanceof HTMLButtonElement && control.getAttribute("role") === "combobox") {
    await act(async () => control.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.dataset.value === next);
    assert.ok(option, `the "${label}" choice has no option ${next}`);
    await act(async () => option.click());
    return;
  }
  if (!(control instanceof HTMLInputElement
    || control instanceof HTMLSelectElement
    || control instanceof HTMLTextAreaElement)) {
    throw new Error(`the "${label}" label names ${only.htmlFor}, which is not a form control`);
  }
  await act(async () => {
    typeInto(control, next);

    control.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
};

const disabled = (name: string): boolean => {
  const found = buttons().filter((button) => buttonName(button) === name);
  const only = found[0] ?? switchNamed(name);
  if (found.length > 1 || only === undefined) {
    throw new Error(`expected exactly one control named "${name}", found ${String(found.length)}`);
  }
  return only.disabled || only.getAttribute("data-disabled") !== null;
};

export async function chooseWorksheets(worksheets: readonly string[]): Promise<void> {
  const trigger = buttons().find(button => /worksheets?, /u.test(button.getAttribute("aria-label") ?? ""));
  if (trigger === undefined) throw new Error("the reference row draws no worksheet menu");
  await act(async () => { trigger.click(); });
  const choices = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  for (const name of worksheets) {
    const choice = choices.find(node => node.textContent === name);
    if (choice === undefined) throw new Error(`no worksheet ${name}`);
    if (choice.getAttribute("aria-checked") !== "true") await act(async () => { choice.click(); });
  }
  for (const choice of choices) {
    if (!worksheets.includes(choice.textContent ?? "") && choice.getAttribute("aria-checked") === "true") await act(async () => { choice.click(); });
  }
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
}

export async function chooseReference(spreadsheet: string, worksheet?: string): Promise<void> {
  const open = buttons().find(button => ["Add spreadsheet", "Change spreadsheet"].includes(button.textContent?.trim() ?? ""));
  if (open === undefined) throw new Error("the dialog draws no Add spreadsheet button");
  await act(async () => { open.click(); });
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="Find a spreadsheet"]');
  if (search === null) throw new Error("the Add spreadsheet menu drew no search");
  await act(async () => { typeInto(search, spreadsheet); });
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes(spreadsheet));
  if (item === undefined) throw new Error(`no spreadsheet matches ${spreadsheet}`);
  await act(async () => { item.click(); });
  await settle();
  if (worksheet !== undefined) await chooseWorksheets([worksheet]);
}

export function planIsDrawn(): boolean {
  return document.body.querySelector("#run-start-plan") !== null;
}

export function dialogControls(rerender: OpenDialog["rerender"]): OpenDialog {
  return {
    typedInput,
    fill,
    disabled,
    stage,
    text: () => (document.body.textContent ?? "").replace(/\s+/gu, " "),
    press,
    rerender,
    type,
    enter,
    choosePriority,
    chooseBrowserMode,
    drop,
  };
}
