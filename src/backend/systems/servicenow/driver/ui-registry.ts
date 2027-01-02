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

type InquiryChoice = "Specifically" | "Category";
const inquiryChoice = (page: Page, label: InquiryChoice) => page.getByRole("combobox", { name: `${label}:`, exact: true })
  .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," select2-container ")][1]//a[contains(concat(" ",normalize-space(@class)," ")," select2-choice ")]');

export async function chosenInquiryValue(page: Page, label: InquiryChoice) {
  return (await inquiryChoice(page, label).innerText()).trim();
}

export async function chooseInquiryField(page: Page, label: InquiryChoice, value: string, assertCurrent: () => void) {
  const search = page.getByRole("combobox", { name: `Select ${label}:`, exact: true });
  assertCurrent();
  await inquiryChoice(page, label).click();
  assertCurrent();
  await search.fill(value);
  const option = search
    .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," select2-drop ")][1]//*[contains(concat(" ",normalize-space(@class)," ")," select2-result-label ")]')
    .filter({ hasText: value });
  if ((await option.innerText()).trim() !== value) throw new Error("The inquiry option did not match.");
  assertCurrent();
  await option.click();
  if (await chosenInquiryValue(page, label) !== value) throw new Error("The chosen inquiry option did not persist.");
}

export async function attachInquiryPdf(page: Page, name: string, buffer: Buffer, assertCurrent: () => void) {
  const input = page.locator('input[type="file"]');
  if (await input.count() !== 1 || !inquiryRoute(page.url())) throw new Error("OATH_INQUIRY_UNPROVED: Expected one PDF input.");
  const shown = page.getByText(name, { exact: true });
  if (await shown.count() !== 0) throw new Error("OATH_INQUIRY_UNPROVED: The PDF name was already present.");
  assertCurrent();
  await input.setInputFiles({ name, mimeType: "application/pdf", buffer });
  await shown.waitFor({ state: "visible", timeout: 10_000 });
  if (await shown.textContent() !== name || await input.count() !== 1 || !inquiryRoute(page.url())) {
    throw new Error("OATH_INQUIRY_UNPROVED: Check the attached PDF name.");
  }
}

export const submitInquiryButton = (page: Page) => page.getByRole("button", { name: "Submit", exact: true });
