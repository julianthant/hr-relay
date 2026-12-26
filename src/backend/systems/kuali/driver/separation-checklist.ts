import type { KualiVisit } from "./document-page.js";

export function checklistRefusal(text: string): string | undefined {
  const instructions = text.split("PLEASE REVIEW AND COMPLETE CHECKLIST");
  if (instructions.length !== 2) return "Kuali checklist instruction is missing or ambiguous";
  const instruction = instructions[1] ?? "";
  if (/^\s*-\s*Task 1\b/u.test(instruction)) return undefined;
  if (/^\s*-\s*Task 2\b/u.test(instruction)) {
    return "Kuali checklist is on Task 2. Verify completed Task 1 independently before proceeding";
  }
  return "Kuali checklist does not identify an active Task 1";
}

export async function readChecklistRefusal({ page, assertCurrent }: KualiVisit): Promise<string | undefined> {
  assertCurrent();
  const dialog = page.getByRole("dialog", { name: "Action", exact: true });
  if (await dialog.count() !== 1 || !await dialog.isVisible()) return "Kuali checklist requires one visible Action dialog";
  const text = await dialog.innerText();
  assertCurrent();
  return checklistRefusal(text);
}
