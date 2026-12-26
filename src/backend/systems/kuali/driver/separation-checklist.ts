import type { ElementHandle, Locator, Page } from "playwright";
import type { KualiVisit } from "./document-page.js";

export function checklistRefusal(text: string): string | undefined {
  const instructions = text.split(/\r?\n/u).filter(line => line.includes("PLEASE REVIEW AND COMPLETE CHECKLIST"));
  if (instructions.length !== 1 || !/^PLEASE REVIEW AND COMPLETE CHECKLIST\s*-\s*Task 1$/u.test(instructions[0].trim())) {
    return "Review the active Kuali checklist.";
  }
  return undefined;
}

export function actionDialog(page: Page) {
  return page.getByRole("dialog", { name: "Action", exact: true });
}

export async function actionControl(page: Page, locator: Locator) {
  const scoped = actionDialog(page).locator(locator);
  if (await scoped.count() !== 1) throw new Error("Review the controls in the Kuali Action dialog.");
  return scoped;
}

export async function readChecklistRefusal({ page, assertCurrent }: KualiVisit, documentNumber: string): Promise<string | undefined> {
  assertCurrent();
  const dialog = actionDialog(page);
  if (await dialog.count() !== 1 || !await dialog.isVisible()) return "Review the Kuali Action dialog.";
  if (await dialog.locator('dialog, [role="dialog"], [role="alertdialog"]').count()) return "Review the Kuali Action dialog.";
  const headings = page.getByRole("heading", { level: 1, name: /^\s*\d{3,8}\s*$/u });
  if (await headings.count() !== 1 || await dialog.locator(headings).count() !== 1 || (await headings.innerText()).trim() !== documentNumber) {
    return "Review the document in the Kuali Action dialog.";
  }
  const text = await dialog.innerText();
  assertCurrent();
  return checklistRefusal(text);
}

type Control = ElementHandle<HTMLElement | SVGElement>;

export async function bindChecklist(page: Page, expected: { documentNumber: string; observedEid: string }, dialog: Control, controls: { eid: Control; save: Control }) {
  const heading = await actionDialog(page).getByRole("heading", { level: 1, name: /^\s*\d{3,8}\s*$/u }).elementHandle();
  return dialog.evaluateHandle((root, binding) => {
    const { heading, eid, save, url, documentNumber, observedEid } = binding;
    const parents = new Map([...root.querySelectorAll("input, select, textarea, button, [role=button]")].map(node => [node, node.parentElement]));
    if (save.hasAttribute("aria-labelledby")) throw new Error("Review the Save button in the active Kuali checklist.");
    const saveLabel = save.textContent;
    const saveName = save.getAttribute("aria-label");
    const role = root.getAttribute("role");
    const label = root.getAttribute("aria-label");
    const labelledBy = root.getAttribute("aria-labelledby");
    const owner = {
      active() {
        const instructions = root instanceof HTMLElement
          ? root.innerText.split(/\r?\n/u).filter(line => line.includes("PLEASE REVIEW AND COMPLETE CHECKLIST")) : [];
        return location.href === url && root.isConnected && root.checkVisibility()
          && root.getAttribute("role") === role && root.getAttribute("aria-label") === label && root.getAttribute("aria-labelledby") === labelledBy
          && !root.querySelector('dialog, [role="dialog"], [role="alertdialog"]')
          && instructions.length === 1 && /^PLEASE REVIEW AND COMPLETE CHECKLIST\s*-\s*Task 1$/u.test(instructions[0].trim());
      },
      owns(control: Element) {
        return owner.active() && root.contains(heading) && heading.checkVisibility() && heading.textContent?.trim() === documentNumber
          && root.contains(eid) && eid instanceof HTMLInputElement && eid.checkVisibility() && eid.value.trim() === observedEid
          && parents.get(control) === control.parentElement && root.contains(control) && control.checkVisibility();
      },
      accepts(control: Element) {
        return control === save && !save.hasAttribute("aria-labelledby")
          && save.textContent === saveLabel && save.getAttribute("aria-label") === saveName && owner.owns(save);
      },
    };
    return owner;
  }, { heading, ...controls, url: page.url(), documentNumber: expected.documentNumber, observedEid: expected.observedEid });
}

export type ChecklistOwner = Awaited<ReturnType<typeof bindChecklist>>;

export async function guardEdit(owner: ChecklistOwner, handle: Control) {
  return owner.evaluateHandle((binding, field) => {
    if (!binding.owns(field) || !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) {
      throw new Error("Review the active Kuali checklist.");
    }
    const initial = field.value;
    const listen = new AbortController();
    let refused = false;
    for (const type of ["keydown", "beforeinput", "input", "change", "click"]) {
      window.addEventListener(type, event => {
        if (type === "change" && event.target !== field) return;
        if (!refused && event.target === field && binding.owns(field)) return;
        refused = true;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement || field.type !== "checkbox" && field.type !== "radio") field.value = initial;
      }, { capture: true, signal: listen.signal });
    }
    return {
      stop() {
        listen.abort();
        if (refused || !binding.owns(field)) throw new Error("Review the active Kuali checklist.");
      },
    };
  }, handle);
}
