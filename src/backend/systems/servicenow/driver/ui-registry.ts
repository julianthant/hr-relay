import { ConfigSchema } from "../../../../models/config/schema.js";
import type { Page } from "playwright";

const inquiry = new URL(ConfigSchema.shape.urls.parse(undefined).servicenow.prod.entry);

export function inquiryRoute(raw: string) {
  const url = URL.parse(raw);
  return url?.origin === inquiry.origin && url.pathname === inquiry.pathname && url.username === "" && url.password === ""
    && [...inquiry.searchParams].every(([key, value]) => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key) === value);
}

export const subject = (page: Page) => page.getByRole("textbox", { name: "Subject", exact: true });
export const description = (page: Page) => page.getByRole("textbox", { name: "Description", exact: true });

export async function chooseInquiryField(page: Page, label: "Specifically" | "Category", value: string, assertCurrent: () => void) {
  const choice = page.getByRole("combobox", { name: `${label}:`, exact: true })
    .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," select2-container ")][1]//a[contains(concat(" ",normalize-space(@class)," ")," select2-choice ")]');
  const search = page.getByRole("combobox", { name: `Select ${label}:`, exact: true });
  assertCurrent();
  await choice.click();
  assertCurrent();
  await search.fill(value);
  const option = search
    .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," select2-drop ")][1]//*[contains(concat(" ",normalize-space(@class)," ")," select2-result-label ")]')
    .filter({ hasText: value });
  if ((await option.innerText()).trim() !== value) throw new Error("The inquiry option did not match.");
  assertCurrent();
  await option.click();
  if ((await choice.innerText()).trim() !== value) throw new Error("The chosen inquiry option did not persist.");
}
