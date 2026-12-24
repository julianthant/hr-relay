import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

test.use({ viewport: { width: 1280, height: 720 } });

const fromEnd = (chat: Locator) => chat.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
const LINES = ["one", "two", "three", "four"];

async function readAnswers(page: Page): Promise<Locator> {
  for (const count of [1, 2, 3]) {
    await page.locator("textarea[name=message]").fill("Who is Avery Sample?");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.getByText(/works full time as a Residence Hall Coordinator/u)).toHaveCount(count);
  }
  return page.getByRole("log");
}

test("the end of the last answer stays in view while four lines are typed", async ({ mount, page }) => {
  await mount("assistant/reply/answer-long");
  const chat = await readAnswers(page);
  const field = page.locator("textarea[name=message]");
  const height = await chat.evaluate(element => element.clientHeight);
  expect(await chat.evaluate(element => element.scrollHeight), "the chat is longer than the panel").toBeGreaterThan(height + 100);
  await field.focus();
  for (const line of LINES) {
    await page.keyboard.type(line);
    await expect.poll(() => fromEnd(chat), { message: `after line ${line}` }).toBeLessThan(2);
    await page.keyboard.press("Shift+Enter");
  }
  expect(await chat.evaluate(element => element.clientHeight), "the input grew").toBeLessThan(height - 30);
  await page.keyboard.type("more");
  await expect.poll(() => fromEnd(chat)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: "Scroll to latest message" })).toHaveCount(0);
});

test("a chat that is scrolled up does not move while four lines are typed", async ({ mount, page }) => {
  await mount("assistant/reply/answer-long");
  const chat = await readAnswers(page);
  await chat.evaluate(element => { element.scrollTop = 20; });
  await expect(page.getByRole("button", { name: "Scroll to latest message" })).toBeVisible();
  await page.locator("textarea[name=message]").focus();
  for (const line of LINES) {
    await page.keyboard.type(line);
    await page.keyboard.press("Shift+Enter");
  }
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await chat.evaluate(element => element.scrollTop)).toBe(20);
});

test("each icon of the panel names itself on hover", async ({ mount, page }) => {
  await mount("assistant/reply/answer-long");
  const chat = await readAnswers(page);
  const label = page.locator(".ds-tooltip");
  await page.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("story file") });
  await chat.evaluate(element => { element.scrollTop = 0; });
  for (const name of ["New chat", "Close assistant", "Scroll to latest message", "Remove attachment notes.pdf"]) {
    await page.getByLabel(name, { exact: true }).hover();
    await expect(label).toHaveText(name.replace(" attachment notes.pdf", ""));
    await page.mouse.move(5, 5);
    await expect(label).toHaveCount(0);
  }
});
